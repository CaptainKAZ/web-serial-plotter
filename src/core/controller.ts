import { toast } from 'sonner';
import { ColumnarRingBuffer } from './buffer/ColumnarRingBuffer';
import { parseElfBinary } from './elf/elfService';
import {
  ARESPLOT_CMD,
  buildSetSampleRateFrame,
  buildSetVariableFrame,
  buildStartMonitorFrame,
  formatAckStatus,
} from './protocol/aresplot';
import { listAuthorizedDapDevices } from './rtt/CmsisDapProbe';
import { listAuthorizedStlinkDevices } from './rtt/StlinkProbe';
import {
  getActiveStoredElfId,
  listStoredElfMeta,
  loadStoredElfBytes,
  removeStoredElf,
  saveUploadedElf,
  setActiveStoredElfId,
} from './storage/elfPersistence';
import { RttTransport } from './transport/RttTransport';
import type { AuthorizedDeviceSummary, DataTransport } from './transport/types';
import {
  listAuthorizedSerialPorts,
  WebSerialTransport,
} from './transport/WebSerialTransport';
import {
  AresAckStatus,
  type AresOriginalTypeValue,
  type ChannelConfig,
  type ElfSymbol,
  type MonitoredSlot,
  type ProtocolType,
} from './types';
import { dictionaries } from '../i18n/translations';
import { SERIES_PALETTE, evaluateCaptureReadiness, useAppStore } from '../store/useAppStore';
import type {
  WorkerAckPayload,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../worker/data.worker';

type RawByteSubscriber = (chunk: Uint8Array, droppedBytes: number) => void;

const TERMINAL_HISTORY_CAP = 32768;

/**
 * Framework-agnostic application core & state coordinator.
 * Shared 100% identically between React UI interactions and WebMCP AI Agent tool invocations.
 */
class AppController {
  readonly ringBuffer = new ColumnarRingBuffer(120_000, 0);
  private worker: Worker | null = null;
  private transport: DataTransport | null = null;
  private initialized = false;
  private readonly rawSubscribers = new Set<RawByteSubscriber>();
  private readonly terminalClearListeners = new Set<() => void>();
  // Zero-string-allocation circular byte ring for on-demand MCP terminal snapshot
  private readonly rawHistoryRing = new Uint8Array(TERMINAL_HISTORY_CAP);
  private rawHistoryWritePos = 0;
  private rawHistoryLen = 0;
  private readonly utf8Decoder = new TextDecoder('utf-8', { fatal: false });

  // Rate & throttled UI sync counters
  private pointsInWindow = 0;
  private lastStatsTickMs = performance.now();
  private uiSyncTimer: ReturnType<typeof setInterval> | null = null;

  // Pending ACK resolvers for programmatic/MCP awaitable ACK verification
  private readonly ackWaiters = new Map<
    number,
    Array<(ack: WorkerAckPayload) => void>
  >();

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const st = useAppStore.getState();
    this.ringBuffer.resizeCapacity(st.maxBufferPoints);

    this.initWorker();
    this.startThrottledUiSync();

    // Restore persisted ELF history metadata & auto-load last active ELF firmware!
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

  private t() {
    return dictionaries[useAppStore.getState().locale];
  }

  private initWorker(): void {
    if (typeof Worker === 'undefined') return;
    this.worker = new Worker(new URL('../worker/data.worker.ts', import.meta.url), {
      type: 'module',
    });

    this.worker.onmessage = (ev: MessageEvent<WorkerOutboundMessage>) => {
      const msg = ev.data;
      switch (msg.type) {
        case 'flatBatch': {
          const st = useAppStore.getState();
          if (st.isRecording && msg.frameCount > 0 && msg.channelCount > 0) {
            const prevChCount = this.ringBuffer.channelCount;
            this.ringBuffer.pushFlatBatch(
              msg.timestamps,
              msg.values,
              msg.frameCount,
              msg.channelCount
            );
            this.pointsInWindow += msg.frameCount;
            if (this.ringBuffer.channelCount !== prevChCount) {
              this.syncChannelsMetadata(this.ringBuffer.channelCount);
            }
          }
          if (msg.rawStream && msg.rawStream.byteLength > 0) {
            this.recordRawTailBytes(msg.rawStream);
            for (const sub of this.rawSubscribers) {
              sub(msg.rawStream, msg.droppedRawBytes);
            }
          }
          break;
        }
        case 'ack': {
          this.handleAresplotAck(msg.payload);
          break;
        }
        case 'mcuError': {
          toast.error(`MCU Error [0x${msg.errorCode.toString(16)}]: ${msg.message}`);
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
    // 15 Hz low-overhead UI numerical readout & rate sync (decoupled from 60 FPS WebGL canvas)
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

      if (st.isRecording || st.bufferedPoints !== this.ringBuffer.length || nextRate !== st.sampleRateHz) {
        st.setRuntimePatch({
          sampleRateHz: nextRate,
          bufferedPoints: this.ringBuffer.length,
          latestValues: this.ringBuffer.getLatestValues(),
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

  subscribeTerminalClear(listener: () => void): () => void {
    this.terminalClearListeners.add(listener);
    return () => this.terminalClearListeners.delete(listener);
  }

  private syncWorkerRawForwardState(): void {
    this.postWorker({
      type: 'setRawForward',
      enabled: this.rawSubscribers.size > 0,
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

  private syncChannelsMetadata(targetCount: number): void {
    const st = useAppStore.getState();
    const existing = st.channels;
    const slots = st.monitoredSlots;
    const isAres = st.protocol === 'aresplot' && st.dataSource !== 'simulated';

    const next: ChannelConfig[] = [];
    for (let i = 0; i < targetCount; i++) {
      const prev = existing[i];
      const slot = isAres ? slots[i] : undefined;
      next.push({
        index: i,
        name: slot ? slot.alias || slot.symbol.name : prev?.name || `CH${i + 1}`,
        color: slot ? slot.color : prev?.color || SERIES_PALETTE[i % SERIES_PALETTE.length],
        visible: slot ? slot.visible : prev?.visible ?? true,
      });
    }
    st.setRuntimePatch({ channels: next });
  }

  async listAuthorizedHardware(): Promise<AuthorizedDeviceSummary[]> {
    const [serial, stlink, dap] = await Promise.all([
      listAuthorizedSerialPorts(),
      listAuthorizedStlinkDevices(),
      listAuthorizedDapDevices(),
    ]);
    return [...serial.summaries, ...stlink.summaries, ...dap.summaries];
  }

  /**
   * Connects active data source.
   * When `autoSelectAuthorized` is true (used by WebMCP Agent), attempts gesture-free connection
   * using already-granted WebSerial / WebUSB / WebHID permissions!
   */
  async connect(options?: {
    autoSelectAuthorized?: boolean;
    deviceId?: string;
  }): Promise<void> {
    const st = useAppStore.getState();
    if (st.isConnected) {
      await this.disconnect();
    }

    if (st.dataSource === 'simulated') {
      st.setRuntimePatch({
        isConnected: true,
        pendingPermissionPrompt: { needed: false },
      });
      this.syncChannelsMetadata(st.simConfig.numChannels);
      toast.success(this.t().toast.connected);
      return;
    }

    this.postWorker({
      type: 'configure',
      protocol: st.protocol,
      customCode: st.customParserCode,
    });

    if (st.dataSource === 'webserial') {
      let portIndex: number | undefined;
      if (options?.autoSelectAuthorized || options?.deviceId) {
        const { ports, summaries } = await listAuthorizedSerialPorts();
        if (ports.length === 0) {
          st.setRuntimePatch({
            pendingPermissionPrompt: {
              needed: true,
              source: 'webserial',
              message: 'Agent requested WebSerial connection. Click Connect once to grant browser permission.',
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
      let preHid: Awaited<ReturnType<typeof listAuthorizedDapDevices>>['hidDevices'][number] | undefined;

      if (options?.autoSelectAuthorized || options?.deviceId) {
        if (st.rttConfig.probeType === 'stlink') {
          const { devices } = await listAuthorizedStlinkDevices();
          if (devices.length === 0) {
            st.setRuntimePatch({
              pendingPermissionPrompt: {
                needed: true,
                source: 'rtt',
                message: 'Agent requested ST-Link WebUSB connection. Click Connect once to authorize USB probe.',
              },
            });
            throw new Error(
              'PERMISSION_REQUIRED: No authorized ST-Link USB probe found. Ask the user to click Connect once.'
            );
          }
          preUsb = devices[0];
        } else {
          const { usbDevices, hidDevices } = await listAuthorizedDapDevices();
          if (usbDevices.length > 0) preUsb = usbDevices[0];
          else if (hidDevices.length > 0) preHid = hidDevices[0];
          else {
            st.setRuntimePatch({
              pendingPermissionPrompt: {
                needed: true,
                source: 'rtt',
                message: 'Agent requested CMSIS-DAP connection. Click Connect once to authorize USB/HID probe.',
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
    }

    st.setRuntimePatch({
      isConnected: true,
      pendingPermissionPrompt: { needed: false },
    });
    toast.success(this.t().toast.connected);
  }

  async disconnect(): Promise<void> {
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
    });
    if (!readiness.canToggle) {
      throw new Error(readiness.reason);
    }

    if (st.dataSource === 'simulated') {
      if (!st.isConnected) {
        st.setRuntimePatch({ isConnected: true });
      }
      this.ringBuffer.ensureChannels(st.simConfig.numChannels);
      // Insert segment break anchored to last sample timestamp so pause gap has no connecting line
      // while strictly preserving monotonic timestamp ordering!
      if (this.ringBuffer.length > 0) {
        this.ringBuffer.pushBreak();
      }
      this.syncChannelsMetadata(st.simConfig.numChannels);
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
      this.syncChannelsMetadata(Math.max(1, st.monitoredSlots.length));
      if (st.monitoredSlots.length > 0) {
        await this.syncAresplotMonitorToMcu();
      }
    }
  }

  async stopRecording(): Promise<void> {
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

  clearBuffer(): void {
    const st = useAppStore.getState();
    this.ringBuffer.clear(st.isRecording);
    this.pointsInWindow = 0;
    this.rawHistoryWritePos = 0;
    this.rawHistoryLen = 0;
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

  updateSimConfig(patch: Partial<typeof useAppStore.getState extends () => infer S ? S extends { simConfig: infer C } ? C : never : never>): void {
    const st = useAppStore.getState();
    st.updateSimConfig(patch);
    const updated = useAppStore.getState().simConfig;
    if (st.dataSource === 'simulated') {
      this.syncChannelsMetadata(updated.numChannels);
      if (st.isRecording) {
        this.postWorker({ type: 'updateSim', config: updated });
      }
    }
  }

  /**
   * Parses an ELF firmware binary via local WASM, persists it with exact upload timestamp,
   * and auto-restores any matching monitored variables from previous sessions!
   */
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

    // Auto-rebind previously monitored symbol names against newly parsed ELF addresses!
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
      this.syncChannelsMetadata(restoredSlots.length);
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
    if (st.monitoredSlots.some((s) => s.symbol.address === symbol.address && s.symbol.name === symbol.name)) {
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
    st.setRuntimePatch({
      monitoredSlots: nextSlots,
      savedSlotSymbolNames: nextSlots.map((s) => s.symbol.name),
      bufferedPoints: 0,
      latestValues: [],
    });
    this.syncChannelsMetadata(nextSlots.length);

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

  async sendRawData(input: string, options?: { hex?: boolean; appendCrLf?: boolean }): Promise<void> {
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
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    a.href = url;
    a.download = `ares_plotter_${ts}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success(this.t().toast.csvExported);
    return true;
  }

  private handleAresplotAck(ack: WorkerAckPayload): void {
    const st = useAppStore.getState();
    if (ack.maxMonitorVars !== null && ack.maxMonitorVars > 0 && ack.maxMonitorVars !== st.maxMonitorSlots) {
      st.setRuntimePatch({ maxMonitorSlots: ack.maxMonitorVars });
    }

    if (ack.status === AresAckStatus.OK) {
      if (ack.ackCmdId === ARESPLOT_CMD.SET_VARIABLE || ack.ackCmdId === ARESPLOT_CMD.SET_SAMPLE_RATE) {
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
