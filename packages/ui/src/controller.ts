import { availableSources } from './sources';
import { toast } from 'sonner';
import {
  AresAckStatus,
  ARESPLOT_CMD,
  buildSetSampleRateFrame,
  buildSetVariableFrame,
  buildStartMonitorFrame,
  ColumnarRingBuffer,
  computeFft,
  formatAckStatus,
  getActiveStoredElfId,
  listAuthorizedDapDevices,
  listAuthorizedSerialPorts,
  listAuthorizedStlinkDevices,
  listStoredElfMeta,
  loadStoredElfBytes,
  parseElfBinary,
  removeStoredElf,
  RttTransport,
  saveUploadedElf,
  setActiveStoredElfId,
  WebSerialTransport,
  type AresOriginalTypeValue,
  type AuthorizedDeviceSummary,
  type ChannelConfig,
  type ChannelStatistics,
  type DataTransport,
  type ElfSymbol,
  type MonitoredSlot,
  type ProtocolType,
  type SimulatedConfig,
  type WorkerAckPayload,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from '@plotter/core';
import {
  compileVirtualExpression,
  type CompiledVirtualExpression,
} from './adapters/mathCompat';
import { dictionaries } from './i18n/translations';
import {
  SERIES_PALETTE,
  evaluateCaptureReadiness,
  setCustomStateStorage,
  useAppStore,
  type PanelId,
  type VirtualChannelConfig,
} from './store/useAppStore';
import type {
  DecodedBatchPayload,
  FftReport,
  HostBridgeStreamPacket,
  PlotterHostBridge,
  RemoteActionRequest,
  RingBufferSnapshot,
} from './types/hostBridge';

type RawByteSubscriber = (chunk: Uint8Array, droppedBytes: number) => void;

const TERMINAL_HISTORY_CAP = 32768;

interface ActiveCompiledVirtual {
  config: VirtualChannelConfig;
  compiled: CompiledVirtualExpression;
  channelIndex: number;
}

class HostBridgeDataTransport implements DataTransport {
  readonly kind = 'webserial' as const;
  private dataListeners = new Set<(chunk: Uint8Array) => void>();
  private disconnectListeners = new Set<(reason?: string) => void>();
  private unsubData: (() => void) | null = null;
  private unsubDisconnect: (() => void) | null = null;
  private connected = false;
  private readonly bridge: PlotterHostBridge;

  constructor(bridge: PlotterHostBridge) {
    this.bridge = bridge;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<void> {
    const adapter = this.bridge.transport;
    if (!adapter) {
      this.connected = true;
      return;
    }
    if (adapter.connect) {
      await adapter.connect();
    }
    this.connected = true;
    this.unsubData = adapter.onData
      ? adapter.onData((packet) => {
          for (const listener of this.dataListeners) {
            listener(packet.bytes);
          }
          adapter.ack?.(packet.seq);
        })
      : null;
    this.unsubDisconnect = adapter.onDisconnect
      ? adapter.onDisconnect((reason) => {
          this.connected = false;
          for (const listener of this.disconnectListeners) {
            listener(reason);
          }
        })
      : null;
  }

  async disconnect(): Promise<void> {
    this.unsubData?.();
    this.unsubDisconnect?.();
    this.unsubData = null;
    this.unsubDisconnect = null;
    this.connected = false;
    await this.bridge.transport?.disconnect?.();
  }

  async write(data: Uint8Array): Promise<void> {
    await this.bridge.transport?.write?.(data);
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onDisconnect(listener: (reason?: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }
}

/**
 * Framework-agnostic application core & state coordinator.
 * Shared across React UI, VS Code Webview HostBridge, and WebMCP AI Agent tools.
 */
class AppController {
  readonly ringBuffer = new ColumnarRingBuffer(120_000, 0);
  private worker: Worker | null = null;
  private transport: DataTransport | null = null;
  private lastConnectedStlinkId: string | null = null;
  private initialized = false;
  private readonly rawSubscribers = new Set<RawByteSubscriber>();
  private readonly parsedLineSubscribers = new Set<(lines: string[]) => void>();
  private readonly terminalClearListeners = new Set<() => void>();
  private readonly rawHistoryRing = new Uint8Array(TERMINAL_HISTORY_CAP);
  private rawHistoryWritePos = 0;
  private rawHistoryLen = 0;
  private readonly utf8Decoder = new TextDecoder('utf-8', { fatal: false });

  // Rate & throttled UI sync counters
  private pointsInWindow = 0;
  private lastStatsTickMs = performance.now();
  private uiSyncTimer: ReturnType<typeof setInterval> | null = null;

  // Virtual channels tracking (physical channels always stay at 0 .. physicalChannelCount - 1)
  private physicalChannelCount = 0;
  private activeVirtualChannels: ActiveCompiledVirtual[] = [];
  private virtualRecomputeTimer: ReturnType<typeof setTimeout> | null = null;
  private rowScratch = new Float32Array(16);
  private batchScratch = new Float32Array(1024);

  // Host bridge integration (Standalone vs VS Code Webview)
  private hostBridge: PlotterHostBridge | null = null;
  private hostCleanups: Array<() => void> = [];
  private isLeader = true;
  private isApplyingRemoteState = false;
  private lastClearSeq = 0;

  // Pending ACK resolvers
  private readonly ackWaiters = new Map<
    number,
    Array<(ack: WorkerAckPayload) => void>
  >();

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const st = useAppStore.getState();
    this.ringBuffer.resizeCapacity(st.maxBufferPoints);
    this.ringBuffer.enableHighPrecisionColumn(0);
    this.ringBuffer.enableHighPrecisionColumn(st.fftConfig.timestampChannel);

    this.initWorker();
    this.compileVirtualChannels({ recomputeHistory: false });
    this.startThrottledUiSync();

    // Restore persisted ELF history metadata & auto-load last active ELF firmware
    const storedList = listStoredElfMeta();
    const activeId = getActiveStoredElfId() ?? storedList[0]?.id ?? null;
    st.setRuntimePatch({ storedElfList: storedList, activeElfId: activeId });

    if (activeId) {
      const bytes = await loadStoredElfBytes(activeId);
      const metaItem = storedList.find((m) => m.id === activeId);
      if (bytes && metaItem) {
        try {
          await this.loadElfBytes(metaItem.fileName, bytes, {
            persist: false,
            existingId: activeId,
            silentToast: true,
          });
        } catch (err) {
          console.warn('Failed to auto-restore saved ELF:', err);
        }
      }
    }
  }

  /**
   * 绑定宿主桥接（Standalone 或 VS Code Webview）。
   * 返回清理函数以卸载监听。
   */
  setHostBridge(bridge: PlotterHostBridge | null): () => void {
    for (const fn of this.hostCleanups) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.hostCleanups = [];
    this.hostBridge = bridge;

    const st = useAppStore.getState();
    if (!bridge) {
      this.isLeader = true;
      st.setRuntimePatch({ hostMode: 'standalone' });
      setCustomStateStorage(null);
      return () => {};
    }

    this.isLeader = bridge.hostMode !== 'vscode' ? true : (bridge.isLeader ?? true);
    st.setRuntimePatch({ hostMode: bridge.hostMode });

    if (bridge.stateStorage) {
      setCustomStateStorage(bridge.stateStorage);
      // 重新从宿主存储恢复状态
      Promise.resolve(useAppStore.persist.rehydrate()).catch(() => {});
    }

    if (bridge.initialTheme) {
      st.setTheme(bridge.initialTheme);
    }

    if (bridge.onThemeChange) {
      const unsub = bridge.onThemeChange((theme) => {
        useAppStore.getState().setTheme(theme);
      });
      this.hostCleanups.push(unsub);
    }

    if (bridge.onLoadElf) {
      const unsub = bridge.onLoadElf(({ fileName, bytes }) => {
        this.loadElfBytes(fileName, bytes).catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err));
        });
      });
      this.hostCleanups.push(unsub);
    }

    if (bridge.onLeaderChange) {
      const unsub = bridge.onLeaderChange((nextLeader) => {
        this.isLeader = nextLeader;
        this.syncWorkerRawForwardState();
        if (nextLeader) {
          this.publishCurrentSharedState();
        }
      });
      this.hostCleanups.push(unsub);
    }

    if (bridge.hostMode === 'vscode' && bridge.transport?.onData) {
      const unsub = bridge.transport.onData((packet) => {
        if (this.isLeader) {
          this.pushHostStreamPacket(packet);
        }
      });
      this.hostCleanups.push(unsub);
    }

    if (bridge.onDecodedBatch) {
      const unsub = bridge.onDecodedBatch((batch) => {
        if (!this.isLeader) {
          this.handleRemoteDecodedBatch(batch);
        }
      });
      this.hostCleanups.push(unsub);
    }

    if (bridge.onSharedState) {
      const unsub = bridge.onSharedState((patch) => {
        this.applyRemoteSharedState(patch);
      });
      this.hostCleanups.push(unsub);
    }

    if (bridge.onRemoteAction) {
      const unsub = bridge.onRemoteAction((req) => this.handleRemoteAction(req));
      this.hostCleanups.push(unsub);
    }

    if (bridge.publishSharedState) {
      const unsub = useAppStore.subscribe((state, prev) => {
        if (this.isApplyingRemoteState) return;
        const diff: Record<string, unknown> = {};
        let changed = false;
        const syncKeys = [
          'dataSource',
          'protocol',
          'serialConfig',
          'simConfig',
          'channels',
          'virtualChannels',
          'quatMapping',
          'xyConfig',
          'xyzConfig',
          'fftConfig',
          'isConnected',
          'isRecording',
          'sampleRateHz',
          'locale',
          'terminalMode',
          'maxBufferPoints',
        ] as const;
        for (const k of syncKeys) {
          if (state[k] !== prev[k]) {
            diff[k] = state[k];
            if (k === 'serialConfig') {
              diff.baudRate = state.serialConfig.baudRate;
            }
            changed = true;
          }
        }
        if (changed) {
          this.hostBridge?.publishSharedState?.(diff);
        }
      });
      this.hostCleanups.push(unsub);
    }

    bridge.registerApi?.({
      getFftReport: () => this.getFftReport(),
      getChannelStats: () => this.getChannelStats(),
      loadElfBytes: (fileName, bytes) => this.loadElfBytes(fileName, bytes),
      pushStreamPacket: (packet) => this.pushHostStreamPacket(packet),
      exportRingBufferSnapshot: (maxPoints) => this.exportRingBufferSnapshot(maxPoints),
      importRingBufferSnapshot: (snap) => this.importRingBufferSnapshot(snap),
    });

    return () => {
      for (const fn of this.hostCleanups) {
        try {
          fn();
        } catch {
          // Ignore
        }
      }
      this.hostCleanups = [];
      if (this.hostBridge === bridge) {
        this.hostBridge = null;
      }
    };
  }

  /**
   * 接收来自 VS Code 宿主 HostBridgeTransport 的二进制包，推入 Worker 并立即回传 ack(seq)。
   */
  /**
   * 请求宿主打开/聚焦某个原生仪器标签页（Standalone 下直接切换面板可见性）。
   */
  async openHostPanel(panelId: PanelId): Promise<void> {
    if (this.hostBridge?.openPanel) {
      await this.hostBridge.openPanel(panelId);
      return;
    }
    useAppStore.getState().setPanelVisible(panelId, true);
  }

  private publishCurrentSharedState(): void {
    if (!this.hostBridge?.publishSharedState) return;
    const s = useAppStore.getState();
    this.hostBridge.publishSharedState({
      dataSource: s.dataSource,
      protocol: s.protocol,
      serialConfig: s.serialConfig,
      baudRate: s.serialConfig.baudRate,
      simConfig: s.simConfig,
      channels: s.channels,
      virtualChannels: s.virtualChannels,
      quatMapping: s.quatMapping,
      xyConfig: s.xyConfig,
      xyzConfig: s.xyzConfig,
      fftConfig: s.fftConfig,
      isConnected: s.isConnected,
      isRecording: s.isRecording,
      sampleRateHz: s.sampleRateHz,
      locale: s.locale,
      terminalMode: s.terminalMode,
      maxBufferPoints: s.maxBufferPoints,
    });
  }

  private applyRemoteSharedState(patch: Record<string, unknown>): void {
    if (!patch || typeof patch !== 'object') return;
    this.isApplyingRemoteState = true;
    try {
      if (patch.__action === 'clearBuffers' || patch.__action === 'clearBuffer') {
        const seq = typeof patch.__clearSeq === 'number' ? patch.__clearSeq : 0;
        if (seq === 0 || seq !== this.lastClearSeq) {
          this.lastClearSeq = seq;
          this.clearBufferLocal();
        }
        return;
      }

      const next: Record<string, unknown> = {};
      const st = useAppStore.getState();
      const allowedKeys = [
        'dataSource',
        'protocol',
        'serialConfig',
        'simConfig',
        'channels',
        'virtualChannels',
        'quatMapping',
        'xyConfig',
        'xyzConfig',
        'fftConfig',
        'isConnected',
        'isRecording',
        'sampleRateHz',
        'locale',
        'terminalMode',
        'maxBufferPoints',
      ] as const;

      for (const k of allowedKeys) {
        if (k === 'dataSource' && !availableSources.includes(String(patch[k]))) continue;
        if (k in patch && patch[k] !== undefined) {
          next[k] = patch[k];
        }
      }

      if (typeof patch.baudRate === 'number' && Number.isFinite(patch.baudRate)) {
        const baseSerial = (next.serialConfig as typeof st.serialConfig | undefined) ?? st.serialConfig;
        if (baseSerial.baudRate !== patch.baudRate) {
          next.serialConfig = { ...baseSerial, baudRate: patch.baudRate };
        }
      }

      if (typeof next.maxBufferPoints === 'number') {
        this.ringBuffer.resizeCapacity(next.maxBufferPoints);
      }

      if (Object.keys(next).length > 0) {
        useAppStore.setState(next as Partial<ReturnType<typeof useAppStore.getState>>);
      }

      if ('virtualChannels' in next || 'channels' in next) {
        const hadPhysData = this.physicalChannelCount > 0 || this.ringBuffer.channelCount > 0;
        const remoteChannels = 'channels' in next ? useAppStore.getState().channels : null;
        this.compileVirtualChannels({ recomputeHistory: true });
        if (!hadPhysData && remoteChannels && remoteChannels.length > 0) {
          useAppStore.getState().setRuntimePatch({ channels: remoteChannels });
        }
      }

      if ('protocol' in next && this.isLeader) {
        const cur = useAppStore.getState();
        this.postWorker({
          type: 'configure',
          protocol: cur.protocol,
          customCode: cur.customParserCode,
        });
      }
    } finally {
      this.isApplyingRemoteState = false;
    }
  }

  private handleRemoteDecodedBatch(batch: DecodedBatchPayload): void {
    if (batch.frameCount > 0 && batch.channelCount > 0) {
      const st = useAppStore.getState();
      if (st.isRecording) {
        this.ingestPhysicalFlatBatch(
          batch.timestamps,
          batch.values,
          batch.frameCount,
          batch.channelCount
        );
      }
      this.emitParsedFrames(batch.timestamps, batch.values, batch.frameCount, batch.channelCount);
    }
    if (batch.rawStream && batch.rawStream.byteLength > 0) {
      this.recordRawTailBytes(batch.rawStream);
      for (const sub of this.rawSubscribers) {
        sub(batch.rawStream, batch.droppedRawBytes ?? 0);
      }
    }
  }

  private async handleRemoteAction(req: RemoteActionRequest): Promise<unknown> {
    if (!this.isLeader) return { ok: false, ignored: true };
    switch (req.action) {
      case 'startRecording':
        await this.startRecording();
        return { ok: true };
      case 'stopRecording':
        await this.stopRecording();
        return { ok: true };
      case 'clearBuffers':
      case 'clearBuffer':
        this.clearBuffer();
        return { ok: true };
      case 'connect':
        await this.connect();
        return { ok: true };
      case 'disconnect':
        await this.disconnect();
        return { ok: true };
    }
  }

  exportRingBufferSnapshot(maxPoints = 16384): RingBufferSnapshot {
    const rb = this.ringBuffer;
    const total = rb.length;
    const chCount = rb.channelCount;
    const take = Math.min(total, Math.max(1, maxPoints));
    const start = total - take;
    const timestamps = new Float64Array(take);
    const values = new Float32Array(take * Math.max(1, chCount));
    if (take > 0 && chCount > 0) {
      for (let i = 0; i < take; i++) {
        const srcIdx = start + i;
        timestamps[i] = rb.getTimestampAt(srcIdx);
        const base = i * chCount;
        for (let ch = 0; ch < chCount; ch++) {
          values[base + ch] = rb.getChannelValueAt(ch, srcIdx);
        }
      }
    }
    return {
      timestamps,
      values,
      frameCount: take,
      channelCount: chCount,
      physicalChannelCount: this.physicalChannelCount || chCount,
    };
  }

  importRingBufferSnapshot(snap: RingBufferSnapshot): void {
    if (!snap || snap.frameCount <= 0 || snap.channelCount <= 0) return;
    this.isApplyingRemoteState = true;
    try {
      this.ringBuffer.clear(false);
      this.physicalChannelCount = Math.max(0, snap.physicalChannelCount || snap.channelCount);
      this.ringBuffer.pushFlatBatch(
        snap.timestamps,
        snap.values,
        snap.frameCount,
        snap.channelCount
      );
      this.syncChannelsMetadata(this.physicalChannelCount);
      useAppStore.getState().setRuntimePatch({
        bufferedPoints: this.ringBuffer.length,
        latestValues: this.ringBuffer.getLatestValues(),
      });
    } finally {
      this.isApplyingRemoteState = false;
    }
  }

  pushHostStreamPacket(packet: HostBridgeStreamPacket): void {
    if (!this.isLeader) {
      this.hostBridge?.transport?.ack?.(packet.seq);
      return;
    }
    const copy = new Uint8Array(packet.bytes);
    this.postWorker(
      {
        type: 'feedChunk',
        chunk: copy,
        timestampMs: packet.timestampMs ?? performance.now(),
      },
      [copy.buffer]
    );
    this.hostBridge?.transport?.ack?.(packet.seq);
  }

  getPhysicalChannelCount(): number {
    return this.physicalChannelCount;
  }

  getVirtualChannelSlotMap(): Map<string, number> {
    const map = new Map<string, number>();
    for (const av of this.activeVirtualChannels) {
      map.set(av.config.id, av.channelIndex);
    }
    return map;
  }

  private t() {
    return dictionaries[useAppStore.getState().locale];
  }

  private initWorker(): void {
    if (typeof Worker === 'undefined') return;
    this.worker = new Worker(
      new URL('../../core/src/worker/data.worker.ts', import.meta.url),
      {
        type: 'module',
      }
    );

    this.worker.onmessage = (ev: MessageEvent<WorkerOutboundMessage>) => {
      const msg = ev.data;
      switch (msg.type) {
        case 'flatBatch': {
          if (!this.isLeader) break;
          const st = useAppStore.getState();
          const hasDecoded = msg.frameCount > 0 && msg.channelCount > 0;
          const hasFrames = st.isRecording && hasDecoded;
          if (hasFrames) {
            this.ingestPhysicalFlatBatch(
              msg.timestamps,
              msg.values,
              msg.frameCount,
              msg.channelCount
            );
          }
          if (hasDecoded) {
            this.emitParsedFrames(msg.timestamps, msg.values, msg.frameCount, msg.channelCount);
          }
          if (msg.rawStream && msg.rawStream.byteLength > 0) {
            this.recordRawTailBytes(msg.rawStream);
            for (const sub of this.rawSubscribers) {
              sub(msg.rawStream, msg.droppedRawBytes);
            }
          }
          const forwardParsedFrames = hasFrames || (hasDecoded && st.terminalMode === 'parsed');
          if (
            this.hostBridge?.publishDecodedBatch &&
            (forwardParsedFrames || (msg.rawStream && msg.rawStream.byteLength > 0))
          ) {
            this.hostBridge.publishDecodedBatch({
              timestamps: forwardParsedFrames ? msg.timestamps : new Float64Array(0),
              values: forwardParsedFrames ? msg.values : new Float32Array(0),
              frameCount: forwardParsedFrames ? msg.frameCount : 0,
              channelCount: forwardParsedFrames ? msg.channelCount : 0,
              rawStream: msg.rawStream ?? undefined,
              droppedRawBytes: msg.droppedRawBytes,
            });
          }
          break;
        }
        case 'ack': {
          this.handleAresplotAck(msg.payload);
          this.emitParsedEventLine(
            `\x1b[32m[ACK]\x1b[0m cmd=0x${msg.payload.ackCmdId.toString(16).padStart(2, '0')} status=${msg.payload.status}${msg.payload.maxMonitorVars !== null ? ` maxVars=${msg.payload.maxMonitorVars}` : ''}`
          );
          break;
        }
        case 'mcuError': {
          toast.error(`MCU Error [0x${msg.errorCode.toString(16)}]: ${msg.message}`);
          this.emitParsedEventLine(
            `\x1b[31m[MCU ERR 0x${msg.errorCode.toString(16).padStart(2, '0')}]\x1b[0m ${msg.message}`
          );
          break;
        }
        case 'warn': {
          console.warn('[Worker]', msg.message);
          break;
        }
        case 'error': {
          toast.error(msg.message);
          break;
        }
      }
    };

    const st = useAppStore.getState();
    if (typeof performance !== 'undefined' && typeof performance.timeOrigin === 'number') {
      this.postWorker({
        type: 'initClock',
        hostTimeOrigin: performance.timeOrigin,
      });
    }
    this.postWorker({
      type: 'configure',
      protocol: st.protocol,
      customCode: st.customParserCode,
    });
    this.syncWorkerRawForwardState();
  }

  private ingestPhysicalFlatBatch(
    timestamps: Float64Array,
    values: Float32Array,
    frameCount: number,
    physCount: number
  ): void {
    const prevPhysCount = this.physicalChannelCount;
    const prevTotalCount = this.ringBuffer.channelCount;

    if (physCount !== prevPhysCount) {
      this.physicalChannelCount = physCount;
      // 物理通道数变化：重新分配虚拟通道槽位并在有历史数据时自动回算
      this.compileVirtualChannels({ recomputeHistory: this.ringBuffer.length > 0 });
    }

    const activeVirtual = this.activeVirtualChannels;
    if (activeVirtual.length === 0) {
      this.ringBuffer.pushFlatBatch(timestamps, values, frameCount, physCount);
    } else {
      const totalCh = physCount + activeVirtual.length;
      const needed = frameCount * totalCh;
      if (this.batchScratch.length < needed) {
        this.batchScratch = new Float32Array(Math.max(needed, this.batchScratch.length * 2));
      }
      if (this.rowScratch.length < totalCh) {
        this.rowScratch = new Float32Array(totalCh);
      }

      for (let f = 0; f < frameCount; f++) {
        const srcBase = f * physCount;
        const dstBase = f * totalCh;
        for (let c = 0; c < physCount; c++) {
          const val = values[srcBase + c];
          this.batchScratch[dstBase + c] = val;
          this.rowScratch[c] = val;
        }
        // 按顺序求值虚拟通道（后面的虚拟通道也可引用前面生成的虚拟通道！）
        for (let v = 0; v < activeVirtual.length; v++) {
          const outVal = activeVirtual[v].compiled.evalRow(this.rowScratch, physCount + v);
          this.batchScratch[dstBase + physCount + v] = outVal;
          this.rowScratch[physCount + v] = outVal;
        }
      }

      this.ringBuffer.pushFlatBatch(
        timestamps,
        this.batchScratch.subarray(0, needed),
        frameCount,
        totalCh
      );
    }

    this.pointsInWindow += frameCount;
    if (this.ringBuffer.channelCount !== prevTotalCount || physCount !== prevPhysCount) {
      this.syncChannelsMetadata(this.physicalChannelCount);
    }
  }

  /**
   * 编译所有虚拟通道配置并回写语法校验错误信息。
   * 物理通道索引永远保持 0 .. physicalChannelCount - 1。
   */
  compileVirtualChannels(options?: { recomputeHistory?: boolean }): void {
    const st = useAppStore.getState();
    const nextActive: ActiveCompiledVirtual[] = [];
    let hasErrorUpdate = false;
    const updatedConfigs = st.virtualChannels.map((vc) => {
      if (!vc.expression.trim()) {
        const err = '表达式不能为空';
        if (vc.error !== err) hasErrorUpdate = true;
        return { ...vc, error: err };
      }
      try {
        const compiled = compileVirtualExpression(vc.expression);
        if (vc.error) hasErrorUpdate = true;
        if (vc.enabled) {
          nextActive.push({
            config: { ...vc, error: null },
            compiled,
            channelIndex: this.physicalChannelCount + nextActive.length,
          });
        }
        return { ...vc, error: null };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (vc.error !== message) hasErrorUpdate = true;
        return { ...vc, error: message };
      }
    });

    this.activeVirtualChannels = nextActive;
    if (hasErrorUpdate) {
      st.setVirtualChannels(updatedConfigs);
    }

    if (options?.recomputeHistory !== false) {
      this.recomputeVirtualChannelsHistory();
    } else {
      this.syncChannelsMetadata(this.physicalChannelCount);
    }
  }

  scheduleVirtualRecompute(delayMs = 300): void {
    if (this.virtualRecomputeTimer) {
      clearTimeout(this.virtualRecomputeTimer);
    }
    this.virtualRecomputeTimer = setTimeout(() => {
      this.virtualRecomputeTimer = null;
      this.compileVirtualChannels({ recomputeHistory: true });
    }, delayMs);
  }

  /**
   * 对现有环形缓冲全量历史数据回算虚拟通道（保留物理通道 0 .. physicalChannelCount - 1 与原始时间戳）。
   */
  recomputeVirtualChannelsHistory(): void {
    const rb = this.ringBuffer;
    const count = rb.length;
    const physCount = Math.max(0, this.physicalChannelCount || rb.channelCount);

    if (count === 0 || physCount === 0) {
      this.syncChannelsMetadata(physCount);
      return;
    }

    const activeVirtual = this.activeVirtualChannels;
    const totalCh = physCount + activeVirtual.length;

    const tsSnap = new Float64Array(count);
    const valSnap = new Float32Array(count * totalCh);
    const row = new Float32Array(totalCh);

    for (let i = 0; i < count; i++) {
      tsSnap[i] = rb.getTimestampAt(i);
      const base = i * totalCh;
      for (let c = 0; c < physCount; c++) {
        const v = c < rb.channelCount ? rb.getChannelValueAt(c, i) : Number.NaN;
        valSnap[base + c] = v;
        row[c] = v;
      }
      for (let v = 0; v < activeVirtual.length; v++) {
        const outVal = activeVirtual[v].compiled.evalRow(row, physCount + v);
        valSnap[base + physCount + v] = outVal;
        row[physCount + v] = outVal;
      }
    }

    rb.clear(false);
    rb.pushFlatBatch(tsSnap, valSnap, count, totalCh);
    this.syncChannelsMetadata(physCount);
    useAppStore.getState().setRuntimePatch({
      bufferedPoints: rb.length,
      latestValues: rb.getLatestValues(),
    });
  }

  private postWorker(msg: WorkerInboundMessage, transfer?: Transferable[]): void {
    if (!this.worker) return;
    if (transfer && transfer.length > 0) {
      this.worker.postMessage(msg, transfer);
    } else {
      this.worker.postMessage(msg);
    }
  }

  private startThrottledUiSync(): void {
    if (this.uiSyncTimer) clearInterval(this.uiSyncTimer);
    this.uiSyncTimer = setInterval(() => {
      const now = performance.now();
      const dtSec = (now - this.lastStatsTickMs) / 1000;
      const st = useAppStore.getState();

      let nextRate = st.sampleRateHz;
      if (dtSec >= 0.5) {
        nextRate = st.isRecording ? Math.round(this.pointsInWindow / dtSec) : 0;
        this.pointsInWindow = 0;
        this.lastStatsTickMs = now;
      }

      if (
        st.isRecording ||
        st.bufferedPoints !== this.ringBuffer.length ||
        nextRate !== st.sampleRateHz
      ) {
        const nextBuffered = this.ringBuffer.length;
        st.setRuntimePatch({
          sampleRateHz: nextRate,
          bufferedPoints: nextBuffered,
          latestValues: this.ringBuffer.getLatestValues(),
        });
        this.hostBridge?.notifyStatus?.({
          isConnected: st.isConnected,
          isRecording: st.isRecording,
          sampleRateHz: nextRate,
          bufferedPoints: nextBuffered,
        });
      }
    }, 66);
  }

  subscribeRawBytes(sub: RawByteSubscriber): () => void {
    this.rawSubscribers.add(sub);
    this.syncWorkerRawForwardState();
    return () => {
      this.rawSubscribers.delete(sub);
      this.syncWorkerRawForwardState();
    };
  }

  subscribeParsedLines(sub: (lines: string[]) => void): () => void {
    this.parsedLineSubscribers.add(sub);
    return () => {
      this.parsedLineSubscribers.delete(sub);
    };
  }

  private emitParsedEventLine(line: string): void {
    if (this.parsedLineSubscribers.size === 0) return;
    for (const sub of this.parsedLineSubscribers) {
      sub([line]);
    }
  }

  private emitParsedFrames(
    timestamps: Float64Array,
    values: Float32Array,
    frameCount: number,
    channelCount: number
  ): void {
    if (this.parsedLineSubscribers.size === 0 || frameCount <= 0 || channelCount <= 0) return;
    const st = useAppStore.getState();
    if (st.terminalMode !== 'parsed') return;
    const maxLinesPerBatch = 6;
    const startIdx = Math.max(0, frameCount - maxLinesPerBatch);
    const lines: string[] = [];
    if (startIdx > 0) {
      lines.push(`\x1b[90m[... +${startIdx} frames ...]\x1b[0m`);
    }
    const protoTag = st.protocol.toUpperCase();
    for (let f = startIdx; f < frameCount; f++) {
      const base = f * channelCount;
      const parts: string[] = [];
      for (let c = 0; c < channelCount; c++) {
        const chName = st.channels[c]?.name || `CH${c + 1}`;
        const v = values[base + c];
        const vStr = Number.isFinite(v)
          ? Math.abs(v) >= 1000
            ? v.toFixed(1)
            : v.toFixed(4)
          : String(v);
        parts.push(`\x1b[36m${chName}\x1b[0m=${vStr}`);
      }
      const tsSec = timestamps[f] ? ((timestamps[f] % 1_000_000) / 1000).toFixed(3) : '0.000';
      lines.push(`\x1b[90m[${protoTag} ${tsSec}s]\x1b[0m ${parts.join('  ')}`);
    }
    for (const sub of this.parsedLineSubscribers) {
      sub(lines);
    }
  }

  subscribeTerminalClear(listener: () => void): () => void {
    this.terminalClearListeners.add(listener);
    return () => this.terminalClearListeners.delete(listener);
  }

  private syncWorkerRawForwardState(): void {
    const multiTabLeader =
      this.hostBridge?.hostMode === 'vscode' &&
      this.isLeader &&
      Boolean(this.hostBridge.publishDecodedBatch);
    this.postWorker({
      type: 'setRawForward',
      enabled: this.rawSubscribers.size > 0 || multiTabLeader,
    });
  }

  private recordRawTailBytes(chunk: Uint8Array): void {
    const len = chunk.byteLength;
    if (len === 0) return;
    if (len >= TERMINAL_HISTORY_CAP) {
      this.rawHistoryRing.set(chunk.subarray(len - TERMINAL_HISTORY_CAP), 0);
      this.rawHistoryWritePos = 0;
      this.rawHistoryLen = TERMINAL_HISTORY_CAP;
      return;
    }
    const first = Math.min(len, TERMINAL_HISTORY_CAP - this.rawHistoryWritePos);
    this.rawHistoryRing.set(chunk.subarray(0, first), this.rawHistoryWritePos);
    if (first < len) {
      this.rawHistoryRing.set(chunk.subarray(first), 0);
    }
    this.rawHistoryWritePos = (this.rawHistoryWritePos + len) % TERMINAL_HISTORY_CAP;
    this.rawHistoryLen = Math.min(TERMINAL_HISTORY_CAP, this.rawHistoryLen + len);
  }

  getRecentTerminalLines(limit = 100): string[] {
    if (this.rawHistoryLen === 0) return [];
    const snap = new Uint8Array(this.rawHistoryLen);
    const start =
      (this.rawHistoryWritePos - this.rawHistoryLen + TERMINAL_HISTORY_CAP) %
      TERMINAL_HISTORY_CAP;
    const first = Math.min(this.rawHistoryLen, TERMINAL_HISTORY_CAP - start);
    snap.set(this.rawHistoryRing.subarray(start, start + first), 0);
    if (first < this.rawHistoryLen) {
      snap.set(this.rawHistoryRing.subarray(0, this.rawHistoryLen - first), first);
    }
    return this.utf8Decoder
      .decode(snap)
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .slice(-Math.max(1, limit));
  }

  private syncChannelsMetadata(physCount: number): void {
    const st = useAppStore.getState();
    const existing = st.channels;
    const slots = st.monitoredSlots;
    const isAres = st.protocol === 'aresplot' && st.dataSource !== 'simulated';

    const next: ChannelConfig[] = [];
    for (let i = 0; i < physCount; i++) {
      const prev = existing[i];
      const slot = isAres ? slots[i] : undefined;
      next.push({
        index: i,
        name: slot ? slot.alias || slot.symbol.name : prev?.name || `CH${i + 1}`,
        color: slot ? slot.color : prev?.color || SERIES_PALETTE[i % SERIES_PALETTE.length],
        visible: slot ? slot.visible : prev?.visible ?? true,
      });
    }

    for (let v = 0; v < this.activeVirtualChannels.length; v++) {
      const av = this.activeVirtualChannels[v];
      const idx = physCount + v;
      av.channelIndex = idx;
      const prev = existing.find((c) => c.index === idx);
      next.push({
        index: idx,
        name: av.config.name || `CH${idx + 1}`,
        color: av.config.color || SERIES_PALETTE[idx % SERIES_PALETTE.length],
        visible: prev?.visible ?? true,
      });
    }

    st.setRuntimePatch({ channels: next });
  }

  /**
   * 统一 FFT 频谱报告 API（供 FftSpectrumView / WebMCP / VS Code Extension 调用）。
   */
  getFftReport(): FftReport {
    const st = useAppStore.getState();
    const cfg = st.fftConfig;
    const chMeta = st.channels;
    const rb = this.ringBuffer;

    if (cfg.timeSource === "channel") {
      rb.enableHighPrecisionColumn(cfg.timestampChannel);
    }

    let selected = cfg.selectedChannels.filter((idx) => idx >= 0 && idx < rb.channelCount);
    if (selected.length === 0 && rb.channelCount > 0) {
      const fallbackIdx =
        cfg.timeSource === "channel" && cfg.timestampChannel === 0 && rb.channelCount > 1
          ? 1
          : 0;
      selected = [fallbackIdx];
    }

    const coreRes = computeFft(rb, {
      timeSource: cfg.timeSource,
      timeChannelIndex: cfg.timestampChannel,
      timestampUnit: cfg.timestampUnit,
      targetChannels: selected,
      fftSize: cfg.fftSize,
      windowType: cfg.windowType,
      scale: cfg.scaleMode,
      removeDc: cfg.removeDc,
      unwrapTimestamps: true,
      useHighPrecisionTime: true,
      resampler: "lagrange6",
      channelNames: chMeta.map((c) => c.name),
    });

    return {
      sampleRateHz: coreRes.sampleRateHz,
      fftSize: coreRes.fftSize,
      windowType: cfg.windowType,
      timeSource: cfg.timeSource,
      timestampChannel: cfg.timestampChannel,
      timestampUnit: cfg.timestampUnit,
      removeDc: cfg.removeDc,
      scaleMode: cfg.scaleMode,
      nonMonotonicWarning: coreRes.nonMonotonicWarning,
      nonMonotonicCount: Math.round(coreRes.negativeDeltaRatio * coreRes.inputSampleCount),
      sampleCount: coreRes.resampledSampleCount,
      channels: coreRes.series.map((ser) => {
        const meta = chMeta[ser.channelIndex];
        const lin = ser.linearMagnitudes;
        const dbArr = new Float32Array(lin.length);
        let maxMag = 0;
        let minDb = 0;
        let maxDb = -180;
        for (let i = 0; i < lin.length; i++) {
          const m = lin[i];
          if (m > maxMag) maxMag = m;
          const db = 20 * Math.log10(Math.max(m, 1e-9));
          dbArr[i] = db;
          if (i === 0 || db < minDb) minDb = db;
          if (i === 0 || db > maxDb) maxDb = db;
        }
        return {
          channelIndex: ser.channelIndex,
          name: meta?.name ?? ser.name,
          color: meta?.color ?? SERIES_PALETTE[ser.channelIndex % SERIES_PALETTE.length],
          frequencies: coreRes.frequencies,
          magnitudes: lin,
          dbValues: dbArr,
          peaks: ser.peaks.map((pk) => ({
            frequencyHz: pk.frequencyHz,
            amplitude: pk.linearAmplitude,
            db: pk.dbAmplitude,
            binIndex: pk.binIndex,
          })),
          dcValue: ser.dcOffset,
          maxMagnitude: maxMag,
          minDb: lin.length > 0 ? minDb : -120,
          maxDb: lin.length > 0 ? maxDb : 0,
        };
      }),
    };
  }

  /**
   * 统一通道统计信息 API（供 WebMCP / VS Code Extension 调用）。
   */
  getChannelStats(): ChannelStatistics[] {
    const names = useAppStore.getState().channels.map((c) => c.name);
    return this.ringBuffer.computeStatistics(names);
  }

  async listAuthorizedHardware(): Promise<AuthorizedDeviceSummary[]> {
    const [serial, stlink, dap] = await Promise.all([
      listAuthorizedSerialPorts(),
      listAuthorizedStlinkDevices(),
      listAuthorizedDapDevices(),
    ]);
    return [...serial.summaries, ...stlink.summaries, ...dap.summaries];
  }

  async connect(options?: {
    autoSelectAuthorized?: boolean;
    forceChooser?: boolean;
    deviceId?: string;
  }): Promise<void> {
    if (!this.isLeader && this.hostBridge?.requestRemoteAction) {
      await this.hostBridge.requestRemoteAction('connect');
      return;
    }
    const st = useAppStore.getState();
    if (st.isConnected) {
      await this.disconnect();
    }

    if (st.dataSource === 'simulated') {
      this.physicalChannelCount = st.simConfig.numChannels;
      st.setRuntimePatch({
        isConnected: true,
        pendingPermissionPrompt: { needed: false },
      });
      this.compileVirtualChannels({ recomputeHistory: false });
      toast.success(this.t().toast.connected);
      return;
    }

    this.postWorker({
      type: 'configure',
      protocol: st.protocol,
      customCode: st.customParserCode,
    });

    // VS Code Webview HostBridge：若当前 Webview 具备原生 WebUSB/WebHID/WebSerial 能力，
    // 优先直连浏览器真实硬件传输层，避免被空壳 HostBridgeDataTransport 截胡。
    const canUseBrowserRtt =
      st.dataSource === 'rtt' &&
      ((st.rttConfig.probeType === 'stlink' && typeof navigator !== 'undefined' && Boolean(navigator.usb)) ||
        (st.rttConfig.probeType === 'cmsis-dap' &&
          typeof navigator !== 'undefined' &&
          Boolean((navigator as unknown as { hid?: unknown }).hid || navigator.usb)));
    const canUseBrowserSerial =
      st.dataSource === 'webserial' && typeof navigator !== 'undefined' && 'serial' in navigator;

    if (
      this.hostBridge?.hostMode === 'vscode' &&
      this.hostBridge.transport &&
      !canUseBrowserRtt &&
      !canUseBrowserSerial
    ) {
      const hostTr = new HostBridgeDataTransport(this.hostBridge);
      hostTr.onData((chunk) => {
        const copy = new Uint8Array(chunk);
        this.postWorker(
          { type: 'feedChunk', chunk: copy, timestampMs: performance.now() },
          [copy.buffer]
        );
      });
      hostTr.onDisconnect((reason) => this.handleTransportDisconnected(reason));
      await hostTr.connect();
      this.transport = hostTr;
      st.setRuntimePatch({
        isConnected: true,
        pendingPermissionPrompt: { needed: false },
      });
      toast.success(this.t().toast.connected);
      return;
    }

    if (st.dataSource === 'webserial') {
      let portIndex: number | undefined;
      if (options?.autoSelectAuthorized || options?.deviceId) {
        const { ports, summaries } = await listAuthorizedSerialPorts();
        if (ports.length === 0) {
          st.setRuntimePatch({
            pendingPermissionPrompt: {
              needed: true,
              source: 'webserial',
              message:
                'Agent requested WebSerial connection. Click Connect once to grant browser permission.',
            },
          });
          throw new Error(
            'PERMISSION_REQUIRED: No previously authorized serial port found. Please ask the user to click Connect once in the UI.'
          );
        }
        const matchedIdx = options?.deviceId
          ? summaries.findIndex((s) => s.id === options.deviceId)
          : 0;
        portIndex = matchedIdx >= 0 ? matchedIdx : 0;
      }

      const serialTr = new WebSerialTransport(st.serialConfig, portIndex);
      serialTr.onData((chunk) => {
        const copy = new Uint8Array(chunk);
        this.postWorker({ type: 'feedChunk', chunk: copy, timestampMs: performance.now() }, [
          copy.buffer,
        ]);
      });
      serialTr.onDisconnect((reason) => this.handleTransportDisconnected(reason));
      await serialTr.connect();
      this.transport = serialTr;
    } else if (st.dataSource === 'rtt') {
      let preUsb: USBDevice | undefined;
      let preHid:
        | Awaited<ReturnType<typeof listAuthorizedDapDevices>>['hidDevices'][number]
        | undefined;

      if (st.rttConfig.probeType === 'stlink' && !options?.forceChooser) {
        const { summaries, devices } = await listAuthorizedStlinkDevices();
        if (options?.deviceId) {
          const matchedIdx = summaries.findIndex((item) => item.id === options.deviceId);
          if (matchedIdx >= 0) {
            preUsb = devices[matchedIdx];
            this.lastConnectedStlinkId = summaries[matchedIdx].id;
          }
        } else if (options?.autoSelectAuthorized) {
          if (devices.length === 0) {
            st.setRuntimePatch({
              pendingPermissionPrompt: {
                needed: true,
                source: 'rtt',
                message:
                  'Agent requested ST-Link WebUSB connection. Click Connect once to authorize USB probe.',
              },
            });
            throw new Error(
              'PERMISSION_REQUIRED: No authorized ST-Link USB probe found. Ask the user to click Connect once.'
            );
          }
          const rememberedIdx = this.lastConnectedStlinkId
            ? summaries.findIndex((item) => item.id === this.lastConnectedStlinkId)
            : -1;
          const pickIdx = rememberedIdx >= 0 ? rememberedIdx : 0;
          preUsb = devices[pickIdx];
          this.lastConnectedStlinkId = summaries[pickIdx]?.id ?? null;
        } else if (devices.length === 1) {
          // Single authorized ST-Link: reconnect seamlessly without repeated popup.
          // When >= 2 ST-Links are authorized and none explicitly selected, leave preUsb undefined
          // so the browser native WebUSB chooser lets the user pick the intended probe.
          preUsb = devices[0];
          this.lastConnectedStlinkId = summaries[0]?.id ?? null;
        }
      }
      if ((options?.autoSelectAuthorized || options?.deviceId) && !options?.forceChooser && st.rttConfig.probeType !== 'stlink') {
        if (false) {
        } else {
          const { usbDevices, hidDevices } = await listAuthorizedDapDevices();
          if (usbDevices.length > 0) preUsb = usbDevices[0];
          else if (hidDevices.length > 0) preHid = hidDevices[0];
          else {
            st.setRuntimePatch({
              pendingPermissionPrompt: {
                needed: true,
                source: 'rtt',
                message:
                  'Agent requested CMSIS-DAP connection. Click Connect once to authorize USB/HID probe.',
              },
            });
            throw new Error(
              'PERMISSION_REQUIRED: No authorized CMSIS-DAP probe found. Ask the user to click Connect once.'
            );
          }
        }
      }

      const rttTr = new RttTransport({
        config: st.rttConfig,
        elfRttSymbolAddress: st.elfMetadata?.rtt_symbol_address ?? null,
        elfRamRegions: st.elfMetadata?.ram_regions,
        preselectedUsbDevice: preUsb,
        preselectedHidDevice: preHid,
        onControlBlockLocated: (cb) => {
          useAppStore.getState().setRuntimePatch({ rttControlBlock: cb });
        },
      });
      rttTr.onData((chunk) => {
        const copy = new Uint8Array(chunk);
        this.postWorker({ type: 'feedChunk', chunk: copy, timestampMs: performance.now() }, [
          copy.buffer,
        ]);
      });
      rttTr.onDisconnect((reason) => this.handleTransportDisconnected(reason));
      await rttTr.connect();
      this.transport = rttTr;
      const unsubRttCh = useAppStore.subscribe((next, prev) => {
        if (
          this.transport === rttTr &&
          (next.rttConfig.upChannel !== prev.rttConfig.upChannel ||
            next.rttConfig.downChannel !== prev.rttConfig.downChannel)
        ) {
          rttTr.setChannels(next.rttConfig.upChannel, next.rttConfig.downChannel);
        }
      });
      rttTr.onDisconnect(() => unsubRttCh());
    }

    st.setRuntimePatch({
      isConnected: true,
      pendingPermissionPrompt: { needed: false },
    });
    toast.success(this.t().toast.connected);
  }

  async disconnect(): Promise<void> {
    if (!this.isLeader && this.hostBridge?.requestRemoteAction) {
      await this.hostBridge.requestRemoteAction('disconnect');
      return;
    }
    const st = useAppStore.getState();
    if (st.isRecording) {
      await this.stopRecording();
    }
    if (this.transport) {
      const tr = this.transport;
      this.transport = null;
      await tr.disconnect();
    }
    st.setRuntimePatch({
      isConnected: false,
      rttControlBlock: null,
    });
  }

  private handleTransportDisconnected(reason?: string): void {
    this.transport = null;
    const st = useAppStore.getState();
    this.postWorker({ type: 'stop' });
    st.setRuntimePatch({
      isConnected: false,
      isRecording: false,
      sampleRateHz: 0,
      rttControlBlock: null,
    });
    toast.info(reason ? `${this.t().toast.disconnected}: ${reason}` : this.t().toast.disconnected);
  }

  async startRecording(): Promise<void> {
    if (!this.isLeader && this.hostBridge?.requestRemoteAction) {
      await this.hostBridge.requestRemoteAction('startRecording');
      return;
    }
    const st = useAppStore.getState();
    if (st.isRecording) return;

    const readiness = evaluateCaptureReadiness({
      isRecording: st.isRecording,
      dataSource: st.dataSource,
      isConnected: st.isConnected,
      protocol: st.protocol,
      monitoredSlotsCount: st.monitoredSlots.length,
      customParserCode: st.customParserCode,
      simConfig: st.simConfig,
      maxBufferPoints: st.maxBufferPoints,
      locale: st.locale,
      hostMode: st.hostMode,
    });
    if (!readiness.canToggle) {
      throw new Error(readiness.reason);
    }
    if (this.transport instanceof RttTransport) {
      this.transport.setChannels(st.rttConfig.upChannel, st.rttConfig.downChannel);
    }

    if (st.dataSource === 'simulated') {
      if (!st.isConnected) {
        st.setRuntimePatch({ isConnected: true });
      }
      this.physicalChannelCount = st.simConfig.numChannels;
      this.compileVirtualChannels({ recomputeHistory: false });
      const totalCh = this.physicalChannelCount + this.activeVirtualChannels.length;
      this.ringBuffer.ensureChannels(totalCh);
      if (this.ringBuffer.length > 0) {
        this.ringBuffer.pushBreak();
      }
      this.syncChannelsMetadata(this.physicalChannelCount);
      st.setRuntimePatch({
        isRecording: true,
        plotFollow: true,
        bufferedPoints: this.ringBuffer.length,
      });
      this.postWorker({ type: 'startSim', config: st.simConfig });
      return;
    }

    if (!this.transport || !this.transport.isConnected) {
      throw new Error(readiness.reason);
    }

    if (this.ringBuffer.length > 0) {
      this.ringBuffer.pushBreak();
    }

    this.postWorker({
      type: 'configure',
      protocol: st.protocol,
      customCode: st.customParserCode,
    });

    st.setRuntimePatch({
      isRecording: true,
      plotFollow: true,
      bufferedPoints: this.ringBuffer.length,
    });

    if (st.protocol === 'aresplot') {
      this.physicalChannelCount = Math.max(1, st.monitoredSlots.length);
      this.compileVirtualChannels({ recomputeHistory: false });
      if (st.monitoredSlots.length > 0) {
        await this.syncAresplotMonitorToMcu();
      }
    }
  }

  async stopRecording(): Promise<void> {
    if (!this.isLeader && this.hostBridge?.requestRemoteAction) {
      await this.hostBridge.requestRemoteAction('stopRecording');
      return;
    }
    const st = useAppStore.getState();
    if (!st.isRecording) return;

    this.postWorker({ type: 'stop' });
    st.setRuntimePatch({
      isRecording: false,
      sampleRateHz: 0,
      bufferedPoints: this.ringBuffer.length,
    });

    if (
      st.dataSource !== 'simulated' &&
      st.protocol === 'aresplot' &&
      this.transport?.isConnected
    ) {
      try {
        await this.transport.write(buildStartMonitorFrame([]));
      } catch {
        // Ignore stop frame error if device already closed
      }
    }
  }

  clearBuffers(): void {
    this.clearBuffer();
  }

  clearBuffer(): void {
    if (!this.isLeader && this.hostBridge?.requestRemoteAction) {
      void this.hostBridge.requestRemoteAction('clearBuffers');
      return;
    }
    this.clearBufferLocal();
    if (this.isLeader && this.hostBridge?.publishSharedState) {
      const seq = Date.now();
      this.lastClearSeq = seq;
      this.hostBridge.publishSharedState({ __action: 'clearBuffers', __clearSeq: seq });
    }
  }

  private clearBufferLocal(): void {
    const st = useAppStore.getState();
    this.ringBuffer.clear(st.isRecording);
    this.pointsInWindow = 0;
    this.rawHistoryWritePos = 0;
    this.rawHistoryLen = 0;
    if (!st.isRecording) {
      this.physicalChannelCount = 0;
    }
    for (const onClear of this.terminalClearListeners) {
      onClear();
    }
    st.setRuntimePatch({
      bufferedPoints: 0,
      latestValues: [],
      plotFollow: true,
      channels: st.isRecording ? st.channels : [],
    });
  }

  setMaxBufferPoints(points: number): void {
    const st = useAppStore.getState();
    st.setMaxBufferPoints(points);
    this.ringBuffer.resizeCapacity(useAppStore.getState().maxBufferPoints);
  }

  setProtocol(protocol: ProtocolType, customCode?: string): void {
    const st = useAppStore.getState();
    st.setProtocol(protocol);
    if (customCode !== undefined) {
      st.setCustomParserCode(customCode);
    }
    this.postWorker({
      type: 'configure',
      protocol,
      customCode: customCode ?? useAppStore.getState().customParserCode,
    });
    if (customCode !== undefined && protocol === 'custom') {
      toast.success(this.t().toast.parserUpdated);
    }
  }

  updateSimConfig(patch: Partial<SimulatedConfig>): void {
    const st = useAppStore.getState();
    st.updateSimConfig(patch);
    const updated = useAppStore.getState().simConfig;
    if (st.dataSource === 'simulated') {
      this.physicalChannelCount = updated.numChannels;
      this.compileVirtualChannels({ recomputeHistory: this.ringBuffer.length > 0 });
      if (st.isRecording) {
        this.postWorker({ type: 'updateSim', config: updated });
      }
    }
  }

  async loadElfBytes(
    fileName: string,
    bytes: Uint8Array,
    opts?: { persist?: boolean; existingId?: string; silentToast?: boolean }
  ): Promise<{ symbolCount: number; rttAddress: number | null; elfId: string }> {
    const parsed = await parseElfBinary(bytes);
    const st = useAppStore.getState();

    let elfId = opts?.existingId ?? '';
    let storedList = st.storedElfList;

    if (opts?.persist !== false) {
      const savedMeta = await saveUploadedElf({
        fileName,
        bytes,
        symbolCount: parsed.symbols.length,
        rttSymbolAddress: parsed.metadata.rtt_symbol_address,
      });
      elfId = savedMeta.id;
      storedList = listStoredElfMeta();
    } else if (elfId) {
      setActiveStoredElfId(elfId);
    }

    const targetNames =
      st.monitoredSlots.length > 0
        ? st.monitoredSlots.map((s) => s.symbol.name)
        : st.savedSlotSymbolNames;

    const restoredSlots: MonitoredSlot[] = [];
    for (const symName of targetNames) {
      if (restoredSlots.length >= st.maxMonitorSlots) break;
      const match = parsed.symbols.find(
        (s) => s.name === symName && s.protocolType !== null
      );
      if (match) {
        restoredSlots.push({
          slotIndex: restoredSlots.length,
          symbol: match,
          color: SERIES_PALETTE[restoredSlots.length % SERIES_PALETTE.length],
          visible: true,
        });
      }
    }

    st.setRuntimePatch({
      elfSymbols: parsed.symbols,
      elfMetadata: parsed.metadata,
      activeElfId: elfId,
      storedElfList: storedList,
      monitoredSlots: restoredSlots,
    });

    if (st.protocol === 'aresplot') {
      this.physicalChannelCount = restoredSlots.length;
      this.compileVirtualChannels({ recomputeHistory: false });
      if (st.isRecording && this.transport?.isConnected) {
        await this.syncAresplotMonitorToMcu();
      }
    }

    if (!opts?.silentToast) {
      toast.success(`${this.t().toast.elfLoaded}: ${fileName} (${parsed.symbols.length})`);
    }
    return {
      symbolCount: parsed.symbols.length,
      rttAddress: parsed.metadata.rtt_symbol_address,
      elfId,
    };
  }

  async activateStoredElf(id: string): Promise<boolean> {
    const st = useAppStore.getState();
    const meta = st.storedElfList.find((m) => m.id === id);
    if (!meta) return false;
    const bytes = await loadStoredElfBytes(id);
    if (!bytes) return false;
    await this.loadElfBytes(meta.fileName, bytes, { persist: false, existingId: id });
    return true;
  }

  async deleteStoredElf(id: string): Promise<void> {
    const remaining = await removeStoredElf(id);
    const st = useAppStore.getState();
    if (st.activeElfId === id) {
      if (remaining.length > 0) {
        st.setRuntimePatch({ storedElfList: remaining });
        await this.activateStoredElf(remaining[0].id);
      } else {
        st.setRuntimePatch({
          storedElfList: [],
          activeElfId: null,
          elfSymbols: [],
          elfMetadata: null,
          monitoredSlots: [],
        });
      }
    } else {
      st.setRuntimePatch({ storedElfList: remaining });
    }
  }

  async addMonitoredSymbol(symbol: ElfSymbol): Promise<boolean> {
    if (symbol.protocolType === null) {
      toast.error(`Unsupported type for AresPlot: ${symbol.type_name}`);
      return false;
    }
    const st = useAppStore.getState();
    if (st.monitoredSlots.length >= st.maxMonitorSlots) {
      toast.error(`Max monitor slots (${st.maxMonitorSlots}) reached.`);
      return false;
    }
    if (
      st.monitoredSlots.some(
        (s) => s.symbol.address === symbol.address && s.symbol.name === symbol.name
      )
    ) {
      return true;
    }

    const nextSlots: MonitoredSlot[] = [
      ...st.monitoredSlots,
      {
        slotIndex: st.monitoredSlots.length,
        symbol,
        color: SERIES_PALETTE[st.monitoredSlots.length % SERIES_PALETTE.length],
        visible: true,
      },
    ];
    await this.applyMonitoredSlots(nextSlots);
    return true;
  }

  async removeMonitoredSlot(slotIndex: number): Promise<void> {
    const st = useAppStore.getState();
    const nextSlots = st.monitoredSlots
      .filter((_, idx) => idx !== slotIndex)
      .map((s, idx) => ({ ...s, slotIndex: idx }));
    await this.applyMonitoredSlots(nextSlots);
  }

  async reorderMonitoredSlots(fromIndex: number, toIndex: number): Promise<void> {
    const st = useAppStore.getState();
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= st.monitoredSlots.length ||
      toIndex >= st.monitoredSlots.length
    ) {
      return;
    }
    const copy = [...st.monitoredSlots];
    const [moved] = copy.splice(fromIndex, 1);
    copy.splice(toIndex, 0, moved);
    const nextSlots = copy.map((s, idx) => ({ ...s, slotIndex: idx }));
    await this.applyMonitoredSlots(nextSlots);
  }

  async setMonitoredSymbolsByList(symbols: ElfSymbol[]): Promise<void> {
    const st = useAppStore.getState();
    const valid = symbols
      .filter((s) => s.protocolType !== null)
      .slice(0, st.maxMonitorSlots)
      .map((symbol, idx) => ({
        slotIndex: idx,
        symbol,
        color: SERIES_PALETTE[idx % SERIES_PALETTE.length],
        visible: true,
      }));
    await this.applyMonitoredSlots(valid);
  }

  private async applyMonitoredSlots(nextSlots: MonitoredSlot[]): Promise<void> {
    const st = useAppStore.getState();
    this.ringBuffer.clear(false);
    this.physicalChannelCount = nextSlots.length;
    st.setRuntimePatch({
      monitoredSlots: nextSlots,
      savedSlotSymbolNames: nextSlots.map((s) => s.symbol.name),
      bufferedPoints: 0,
      latestValues: [],
    });
    this.compileVirtualChannels({ recomputeHistory: false });

    if (st.isRecording && st.protocol === 'aresplot' && this.transport?.isConnected) {
      await this.syncAresplotMonitorToMcu();
    }
  }

  async syncAresplotMonitorToMcu(): Promise<WorkerAckPayload | null> {
    const st = useAppStore.getState();
    if (!this.transport || !this.transport.isConnected) return null;

    const specs = st.monitoredSlots
      .filter((s) => s.symbol.protocolType !== null)
      .map((s) => ({
        address: s.symbol.address,
        originalType: s.symbol.protocolType as AresOriginalTypeValue,
      }));
    const frame = buildStartMonitorFrame(specs);
    const ackPromise = this.waitForAck(ARESPLOT_CMD.START_MONITOR, 1200);
    await this.transport.write(frame);
    return ackPromise;
  }

  async writeMcuVariable(
    address: number,
    originalType: AresOriginalTypeValue,
    value: number
  ): Promise<WorkerAckPayload | null> {
    if (!this.transport || !this.transport.isConnected) {
      throw new Error('Device transport is not connected.');
    }
    const frame = buildSetVariableFrame(address, originalType, value);
    const ackPromise = this.waitForAck(ARESPLOT_CMD.SET_VARIABLE, 1200);
    await this.transport.write(frame);
    toast.info(this.t().toast.varWriteSent);
    return ackPromise;
  }

  async setMcuSampleRate(rateHz: number): Promise<WorkerAckPayload | null> {
    useAppStore.getState().setAresSampleRateHz(rateHz);
    if (!this.transport || !this.transport.isConnected) {
      throw new Error('Device transport is not connected.');
    }
    const frame = buildSetSampleRateFrame(rateHz);
    const ackPromise = this.waitForAck(ARESPLOT_CMD.SET_SAMPLE_RATE, 1200);
    await this.transport.write(frame);
    return ackPromise;
  }

  async sendRawData(
    input: string,
    options?: { hex?: boolean; appendCrLf?: boolean }
  ): Promise<void> {
    if (!this.transport || !this.transport.isConnected) {
      throw new Error('Transport is not connected.');
    }
    let bytes: Uint8Array;
    if (options?.hex) {
      const clean = input.replace(/[^0-9a-fA-F]/g, '');
      if (clean.length === 0 || clean.length % 2 !== 0) {
        throw new Error('Invalid HEX string (must contain pairs of hex digits).');
      }
      bytes = new Uint8Array(clean.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      }
    } else {
      const text = options?.appendCrLf ? `${input}\r\n` : input;
      bytes = new TextEncoder().encode(text);
    }
    await this.transport.write(bytes);
  }

  exportCsv(): boolean {
    if (this.ringBuffer.length === 0) return false;
    const names = useAppStore.getState().channels.map((c) => c.name);
    const blob = this.ringBuffer.buildCsvBlob(names);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `ares_plotter_${ts}.csv`;

    // VS Code Webview 沙盒下优先走 hostBridge.saveFile 规避 <a download> 拦截
    if (this.hostBridge?.saveFile) {
      Promise.resolve(
        this.hostBridge.saveFile({
          fileName,
          mimeType: 'text/csv;charset=utf-8;',
          content: blob,
        })
      )
        .then((ok) => {
          if (ok !== false) {
            toast.success(this.t().toast.csvExported);
          }
        })
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
      return true;
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success(this.t().toast.csvExported);
    return true;
  }

  private handleAresplotAck(ack: WorkerAckPayload): void {
    const st = useAppStore.getState();
    if (
      ack.maxMonitorVars !== null &&
      ack.maxMonitorVars > 0 &&
      ack.maxMonitorVars !== st.maxMonitorSlots
    ) {
      st.setRuntimePatch({ maxMonitorSlots: ack.maxMonitorVars });
    }

    if (ack.status === AresAckStatus.OK) {
      if (
        ack.ackCmdId === ARESPLOT_CMD.SET_VARIABLE ||
        ack.ackCmdId === ARESPLOT_CMD.SET_SAMPLE_RATE
      ) {
        toast.success(this.t().toast.ackOk);
      }
    } else {
      toast.error(
        `${this.t().toast.ackError}: CMD 0x${ack.ackCmdId.toString(16)} -> ${formatAckStatus(ack.status)}`
      );
    }

    const waiters = this.ackWaiters.get(ack.ackCmdId);
    if (waiters && waiters.length > 0) {
      const fn = waiters.shift();
      fn?.(ack);
    }
  }

  private waitForAck(cmdId: number, timeoutMs: number): Promise<WorkerAckPayload | null> {
    return new Promise((resolve) => {
      const list = this.ackWaiters.get(cmdId) ?? [];
      const resolver = (ack: WorkerAckPayload) => {
        clearTimeout(timer);
        resolve(ack);
      };
      const timer = setTimeout(() => {
        const arr = this.ackWaiters.get(cmdId);
        if (arr) {
          const idx = arr.indexOf(resolver);
          if (idx !== -1) arr.splice(idx, 1);
        }
        resolve(null);
      }, timeoutMs);
      list.push(resolver);
      this.ackWaiters.set(cmdId, list);
    });
  }
}

export const appController = new AppController();
