import React from 'react';
import { createRoot } from 'react-dom/client';
import {
  appController,
  PlotterWorkbench,
  useAppStore,
  type DecodedBatchPayload,
  type HostBridgeStreamPacket,
  type PanelId,
  type PlotterHostBridge as UiPlotterHostBridge,
  type PlotterWorkbenchApi,
  type RemoteActionRequest,
  type RingBufferSnapshot,
} from '@plotter/ui';
import '@plotter/ui/index.css';
import type {
  EncodedDecodedBatch,
  EncodedRingBufferSnapshot,
  HostToWebviewMessage,
  PlotterPanelId,
  PlotterTheme,
  WebviewToHostMessage,
} from './api';
import { decodeBase64, encodeBase64 } from './backpressure';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
  getState<T = unknown>(): T | undefined;
  setState<T = unknown>(newState: T): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const vscodeApi: VsCodeWebviewApi = acquireVsCodeApi();

const VALID_PANELS = new Set<PanelId>(['sidebar', 'plot', 'terminal', 'quat', 'xy', 'xyz', 'fft']);

function applyThemeClass(theme: PlotterTheme): void {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.classList.toggle('light', theme === 'light');
  root.dataset.theme = theme;
}

function typedToBase64(view: ArrayBufferView): string {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  return encodeBase64(bytes);
}

function base64ToFloat64(b64: string): Float64Array {
  if (!b64) return new Float64Array(0);
  const bytes = decodeBase64(b64);
  const aligned = bytes.byteOffset % 8 === 0 ? bytes : bytes.slice();
  return new Float64Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 8));
}

function base64ToFloat32(b64: string): Float32Array {
  if (!b64) return new Float32Array(0);
  const bytes = decodeBase64(b64);
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

function encodeDecodedBatch(batch: DecodedBatchPayload): EncodedDecodedBatch {
  return {
    timestampsBase64: typedToBase64(batch.timestamps),
    valuesBase64: typedToBase64(batch.values),
    frameCount: batch.frameCount,
    channelCount: batch.channelCount,
    rawStreamBase64:
      batch.rawStream && batch.rawStream.byteLength > 0 ? encodeBase64(batch.rawStream) : undefined,
    droppedRawBytes: batch.droppedRawBytes,
  };
}

function decodeDecodedBatch(encoded: EncodedDecodedBatch): DecodedBatchPayload {
  return {
    timestamps: base64ToFloat64(encoded.timestampsBase64),
    values: base64ToFloat32(encoded.valuesBase64),
    frameCount: encoded.frameCount,
    channelCount: encoded.channelCount,
    rawStream: encoded.rawStreamBase64 ? decodeBase64(encoded.rawStreamBase64) : undefined,
    droppedRawBytes: encoded.droppedRawBytes,
  };
}

function encodeSnapshot(snap: RingBufferSnapshot): EncodedRingBufferSnapshot {
  return {
    timestampsBase64: typedToBase64(snap.timestamps),
    valuesBase64: typedToBase64(snap.values),
    frameCount: snap.frameCount,
    channelCount: snap.channelCount,
    physicalChannelCount: snap.physicalChannelCount,
  };
}

function decodeSnapshot(enc: EncodedRingBufferSnapshot): RingBufferSnapshot {
  return {
    timestamps: base64ToFloat64(enc.timestampsBase64),
    values: base64ToFloat32(enc.valuesBase64),
    frameCount: enc.frameCount,
    channelCount: enc.channelCount,
    physicalChannelCount: enc.physicalChannelCount,
  };
}

function createUiHostBridge(): { bridge: UiPlotterHostBridge; singlePanel?: PanelId } {
  const rootEl = document.documentElement;
  let sessionId = rootEl.dataset.sessionId || 'default';
  let clientId = rootEl.dataset.clientId || 'standalone-client';
  const rawPanel = rootEl.dataset.singlePanel as PanelId | undefined;
  const singlePanel = rawPanel && VALID_PANELS.has(rawPanel) ? rawPanel : undefined;
  let broadcastChannelName = rootEl.dataset.broadcastChannel || `plotter-stream-${sessionId}`;
  let currentTheme: PlotterTheme = rootEl.dataset.theme === 'light' ? 'light' : 'dark';
  applyThemeClass(currentTheme);

  let reqSeq = 0;
  let activeBroadcast: BroadcastChannel | null = null;
  let workbenchApi: PlotterWorkbenchApi | null = null;
  let suspended = false;
  let resumeAfterSuspend: { wasConnected: boolean; wasRecording: boolean } | null = null;
  let isConnected = true;
  let isLeader = singlePanel === 'sidebar' || !singlePanel;

  const themeListeners = new Set<(theme: PlotterTheme) => void>();
  const streamListeners = new Set<(packet: HostBridgeStreamPacket) => void>();
  const leaderListeners = new Set<(leader: boolean, leaderClientId: string) => void>();
  const sharedStateListeners = new Set<(patch: Record<string, unknown>, senderClientId?: string) => void>();
  const decodedBatchListeners = new Set<(batch: DecodedBatchPayload) => void>();
  const remoteActionListeners = new Set<(req: RemoteActionRequest) => Promise<unknown> | unknown>();
  const pendingSaves = new Map<string, (saved: boolean) => void>();

  const emitChunkAndAck = (seq: number, bytes: Uint8Array, timestampMs: number) => {
    try {
      if (!suspended) {
        const packet: HostBridgeStreamPacket = { seq, bytes, timestampMs };
        if (streamListeners.size > 0) {
          for (const listener of streamListeners) listener(packet);
        } else if (workbenchApi) {
          workbenchApi.pushStreamPacket(packet);
        }
      }
    } finally {
      vscodeApi.postMessage({ type: 'plotter:ack', seq });
    }
  };

  const attachBroadcastChannel = (name: string) => {
    if (typeof BroadcastChannel !== 'function') return;
    if (activeBroadcast && broadcastChannelName === name) return;
    activeBroadcast?.close();
    broadcastChannelName = name;
    try {
      const channel = new BroadcastChannel(name);
      channel.addEventListener('message', (event: MessageEvent) => {
        const msg = event.data as
          | {
              type?: string;
              targetClientId?: string;
              senderClientId?: string;
              seq?: number;
              buffer?: ArrayBuffer;
              timestampMs?: number;
              batch?: DecodedBatchPayload | EncodedDecodedBatch;
            }
          | undefined;
        if (!msg) return;
        if (msg.type === 'plotter:stream-batch' && msg.buffer instanceof ArrayBuffer) {
          if (msg.targetClientId && msg.targetClientId !== clientId) return;
          emitChunkAndAck(msg.seq ?? 0, new Uint8Array(msg.buffer), msg.timestampMs ?? Date.now());
        } else if (msg.type === 'plotter:decoded-batch' && msg.batch) {
          if (msg.senderClientId === clientId || isLeader) return;
          const b = msg.batch as DecodedBatchPayload & Partial<EncodedDecodedBatch>;
          const decoded: DecodedBatchPayload =
            typeof b.timestampsBase64 === 'string'
              ? decodeDecodedBatch(b as EncodedDecodedBatch)
              : (b as DecodedBatchPayload);
          for (const listener of decodedBatchListeners) listener(decoded);
        }
      });
      activeBroadcast = channel;
    } catch {
      activeBroadcast = null;
    }
  };

  const dispatchRpc = async (
    requestId: string,
    method: Extract<HostToWebviewMessage, { type: 'plotter:rpc-request' }>['method'],
    params: Record<string, unknown>
  ) => {
    try {
      let result: unknown;
      switch (method) {
        case 'loadElf': {
          if (!workbenchApi) throw new Error('Plotter workbench API is not ready yet.');
          const fileName = String(params.fileName ?? 'firmware.elf');
          const bytes = decodeBase64(String(params.payloadBase64 ?? ''));
          result = await workbenchApi.loadElfBytes(fileName, bytes);
          break;
        }
        case 'connectRtt': {
          isConnected = true;
          result = { connected: true };
          break;
        }
        case 'exportCsv': {
          result = { ok: appController.exportCsv() };
          break;
        }
        case 'suspendHardwareProbe': {
          suspended = true;
          const snap = useAppStore.getState();
          resumeAfterSuspend = {
            wasConnected: Boolean(snap.isConnected),
            wasRecording: Boolean(snap.isRecording),
          };
          if (snap.isConnected) {
            await appController.disconnect().catch(() => {});
          }
          // Unconditionally sweep any orphaned opened WebUSB / WebHID handles in this iframe
          const nav = navigator as unknown as {
            usb?: {
              getDevices?(): Promise<
                Array<{
                  opened: boolean;
                  configuration?: { interfaces?: Array<{ interfaceNumber: number; claimed?: boolean }> } | null;
                  releaseInterface?(iface: number): Promise<void>;
                  close(): Promise<void>;
                }>
              >;
            };
            hid?: {
              getDevices?(): Promise<Array<{ opened: boolean; close(): Promise<void> }>>;
            };
          };
          const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | undefined> =>
            Promise.race([
              p.catch(() => undefined),
              new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms)),
            ]);
          let closedHandles = 0;
          try {
            if (typeof nav.usb?.getDevices === 'function') {
              for (const dev of await nav.usb.getDevices()) {
                if (!dev.opened) continue;
                const ifaces = dev.configuration?.interfaces ?? [];
                for (const iface of ifaces) {
                  if (iface.claimed !== false && typeof dev.releaseInterface === 'function') {
                    await withTimeout(dev.releaseInterface(iface.interfaceNumber), 400);
                  }
                }
                await withTimeout(dev.close(), 600);
                closedHandles += 1;
              }
            }
          } catch {
            // ignore WebUSB teardown errors
          }
          try {
            if (typeof nav.hid?.getDevices === 'function') {
              for (const dev of await nav.hid.getDevices()) {
                if (!dev.opened) continue;
                await withTimeout(dev.close(), 600);
                closedHandles += 1;
              }
            }
          } catch {
            // ignore WebHID teardown errors
          }
          result = { suspended: true, closedHandles, reason: String(params.reason ?? 'host-suspend') };
          break;
        }
        case 'getHardwareStatus': {
          const snap = useAppStore.getState();
          const nav = navigator as unknown as {
            usb?: { getDevices?(): Promise<Array<{ opened: boolean }>> };
            hid?: { getDevices?(): Promise<Array<{ opened: boolean }>> };
          };
          let openedProbeCount = 0;
          try {
            if (typeof nav.usb?.getDevices === 'function') {
              openedProbeCount += (await nav.usb.getDevices()).filter((d) => d.opened).length;
            }
          } catch {
            // ignore
          }
          try {
            if (typeof nav.hid?.getDevices === 'function') {
              openedProbeCount += (await nav.hid.getDevices()).filter((d) => d.opened).length;
            }
          } catch {
            // ignore
          }
          result = {
            hardwareConnected: Boolean(snap.isConnected) || openedProbeCount > 0,
            isConnected: Boolean(snap.isConnected),
            openedProbeCount,
          };
          break;
        }
        case 'resumeHardwareProbe': {
          suspended = false;
          const prev = resumeAfterSuspend;
          resumeAfterSuspend = null;
          if (prev?.wasConnected) {
            // Allow newly-reset MCU firmware time to initialize SRAM & _SEGGER_RTT before re-attaching
            await new Promise((r) => setTimeout(r, 250));
            let reconnected = false;
            try {
              await appController.connect({ autoSelectAuthorized: true });
              reconnected = true;
            } catch {
              await new Promise((r) => setTimeout(r, 450));
              try {
                await appController.connect({ autoSelectAuthorized: true });
                reconnected = true;
              } catch {
                reconnected = false;
              }
            }
            if (reconnected && prev.wasRecording) {
              await appController.startRecording().catch(() => {});
            }
          }
          result = { suspended: false };
          break;
        }
        case 'exportSnapshot': {
          if (!workbenchApi?.exportRingBufferSnapshot) {
            result = null;
          } else {
            const maxPoints = typeof params.maxPoints === 'number' ? params.maxPoints : 16384;
            result = encodeSnapshot(workbenchApi.exportRingBufferSnapshot(maxPoints));
          }
          break;
        }
        case 'importSnapshot': {
          if (workbenchApi?.importRingBufferSnapshot && params.snapshot) {
            workbenchApi.importRingBufferSnapshot(decodeSnapshot(params.snapshot as EncodedRingBufferSnapshot));
          }
          result = { ok: true };
          break;
        }
        case 'remoteAction': {
          const req: RemoteActionRequest = {
            action: params.action as RemoteActionRequest['action'],
            payload: (params.payload as Record<string, unknown>) ?? {},
          };
          for (const listener of remoteActionListeners) await listener(req);
          result = { ok: true };
          break;
        }
        case 'invokeTool': {
          const toolName = String(params.toolName ?? '');
          if (toolName === 'get_fft_peaks' || toolName === 'mambo_plotter_get_fft_report' || toolName === 'get_fft_report') {
            if (!workbenchApi) throw new Error('Plotter workbench API is not ready.');
            result = workbenchApi.getFftReport();
          } else if (toolName === 'get_channel_stats' || toolName === 'mambo_plotter_get_channel_stats') {
            if (!workbenchApi) throw new Error('Plotter workbench API is not ready.');
            result = workbenchApi.getChannelStats();
          } else {
            const reg = (
              globalThis as {
                navigator?: {
                  modelContext?: {
                    executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
                  };
                };
              }
            ).navigator?.modelContext;
            if (reg?.executeTool) {
              result = await reg.executeTool(toolName, (params.args as Record<string, unknown>) ?? {});
            } else {
              throw new Error(`Tool not handled in webview: ${toolName}`);
            }
          }
          break;
        }
      }
      vscodeApi.postMessage({ type: 'plotter:rpc-response', requestId, ok: true, result });
    } catch (err) {
      vscodeApi.postMessage({
        type: 'plotter:rpc-response',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'plotter:init': {
        sessionId = msg.sessionId;
        clientId = msg.clientId;
        isLeader = msg.isLeader;
        currentTheme = msg.theme;
        applyThemeClass(currentTheme);
        for (const cb of themeListeners) cb(currentTheme);
        for (const cb of leaderListeners) cb(isLeader, msg.leaderClientId);
        if (msg.sharedState && Object.keys(msg.sharedState).length > 0) {
          for (const cb of sharedStateListeners) cb(msg.sharedState, msg.leaderClientId);
        }
        attachBroadcastChannel(msg.broadcastChannel);
        return;
      }
      case 'plotter:theme': {
        currentTheme = msg.theme;
        applyThemeClass(currentTheme);
        for (const cb of themeListeners) cb(currentTheme);
        return;
      }
      case 'plotter:leader-change': {
        isLeader = msg.isLeader;
        for (const cb of leaderListeners) cb(msg.isLeader, msg.leaderClientId);
        return;
      }
      case 'plotter:shared-state': {
        for (const cb of sharedStateListeners) cb(msg.patch, msg.senderClientId);
        return;
      }
      case 'plotter:decoded-batch': {
        if (isLeader) return;
        const decoded = decodeDecodedBatch(msg.batch);
        for (const cb of decodedBatchListeners) cb(decoded);
        return;
      }
      case 'plotter:stream-batch': {
        emitChunkAndAck(msg.seq, decodeBase64(msg.payloadBase64), msg.timestampMs);
        return;
      }
      case 'plotter:rpc-request': {
        void dispatchRpc(msg.requestId, msg.method, msg.params);
        return;
      }
      case 'plotter:save-file-result': {
        const resolve = pendingSaves.get(msg.requestId);
        if (resolve) {
          pendingSaves.delete(msg.requestId);
          resolve(Boolean(msg.ok));
        }
        return;
      }
    }
  });

  attachBroadcastChannel(broadcastChannelName);

  const bridge: UiPlotterHostBridge = {
    hostMode: 'vscode',
    singlePanel,
    clientId,
    isLeader,
    onLeaderChange: (listener) => {
      leaderListeners.add(listener);
      return () => leaderListeners.delete(listener);
    },
    openPanel: (panelId) => {
      vscodeApi.postMessage({ type: 'plotter:open-panel', panelId: panelId as PlotterPanelId });
    },
    publishSharedState: (patch) => {
      vscodeApi.postMessage({ type: 'plotter:shared-state', patch });
    },
    onSharedState: (listener) => {
      sharedStateListeners.add(listener);
      return () => sharedStateListeners.delete(listener);
    },
    publishDecodedBatch: (batch) => {
      if (!isLeader) return;
      if (activeBroadcast) {
        try {
          activeBroadcast.postMessage({
            type: 'plotter:decoded-batch',
            senderClientId: clientId,
            batch,
          });
          return;
        } catch {
          // Fall through to host relay
        }
      }
      vscodeApi.postMessage({ type: 'plotter:decoded-batch', batch: encodeDecodedBatch(batch) });
    },
    onDecodedBatch: (listener) => {
      decodedBatchListeners.add(listener);
      return () => decodedBatchListeners.delete(listener);
    },
    requestRemoteAction: (action, payload) => {
      vscodeApi.postMessage({ type: 'plotter:remote-action', action, payload });
    },
    onRemoteAction: (listener) => {
      remoteActionListeners.add(listener);
      return () => remoteActionListeners.delete(listener);
    },
    stateStorage: {
      getItem: (name) => (vscodeApi.getState<Record<string, string>>() ?? {})[name] ?? null,
      setItem: (name, value) => {
        const bag = { ...(vscodeApi.getState<Record<string, string>>() ?? {}), [name]: value };
        vscodeApi.setState(bag);
      },
      removeItem: (name) => {
        const bag = { ...(vscodeApi.getState<Record<string, string>>() ?? {}) };
        delete bag[name];
        vscodeApi.setState(bag);
      },
    },
    transport: {
      get isConnected() {
        return isConnected;
      },
      onData: (listener) => {
        streamListeners.add(listener);
        return () => streamListeners.delete(listener);
      },
      ack: (seq) => vscodeApi.postMessage({ type: 'plotter:ack', seq }),
    },
    saveFile: async ({ fileName, mimeType, content }) => {
      const requestId = `save-${++reqSeq}`;
      let bytes: Uint8Array;
      if (content instanceof Uint8Array) bytes = content;
      else if (typeof content === 'string') bytes = new TextEncoder().encode(content);
      else bytes = new Uint8Array(await content.arrayBuffer());
      return new Promise<boolean>((resolve) => {
        pendingSaves.set(requestId, resolve);
        vscodeApi.postMessage({
          type: 'plotter:save-file',
          requestId,
          defaultName: fileName,
          mimeType,
          content: encodeBase64(bytes),
          encoding: 'base64',
        });
      });
    },
    registerApi: (api) => {
      workbenchApi = api;
      vscodeApi.postMessage({
        type: 'plotter:ready',
        sessionId,
        clientId,
        panelId: singlePanel as PlotterPanelId | undefined,
      });
    },
    initialTheme: currentTheme,
    onThemeChange: (listener) => {
      themeListeners.add(listener);
      return () => themeListeners.delete(listener);
    },
  };

  return { bridge, singlePanel };
}

const { bridge: hostBridge, singlePanel } = createUiHostBridge();
const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element in serial-plotter webview HTML.');
}
createRoot(container).render(
  <React.StrictMode>
    <PlotterWorkbench hostMode="vscode" hostBridge={hostBridge} singlePanel={singlePanel} />
  </React.StrictMode>
);
