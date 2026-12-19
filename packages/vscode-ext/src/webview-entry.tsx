import React from 'react';
import { createRoot } from 'react-dom/client';
import {
  PlotterWorkbench,
  type HostBridgeStreamPacket,
  type PlotterHostBridge as UiPlotterHostBridge,
  type PlotterWorkbenchApi,
} from '@plotter/ui';
import '@plotter/ui/index.css';
import type {
  HostToWebviewMessage,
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

function applyThemeClass(theme: PlotterTheme): void {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.classList.toggle('light', theme === 'light');
  root.dataset.theme = theme;
}

function createUiHostBridge(): UiPlotterHostBridge {
  const rootEl = document.documentElement;
  let sessionId = rootEl.dataset.sessionId || 'default';
  let broadcastChannelName = rootEl.dataset.broadcastChannel || `plotter-stream-${sessionId}`;
  let currentTheme: PlotterTheme = rootEl.dataset.theme === 'light' ? 'light' : 'dark';
  applyThemeClass(currentTheme);

  let reqSeq = 0;
  let activeBroadcast: BroadcastChannel | null = null;
  let workbenchApi: PlotterWorkbenchApi | null = null;
  let suspended = false;
  let isConnected = true;

  const themeListeners = new Set<(theme: PlotterTheme) => void>();
  const streamListeners = new Set<(packet: HostBridgeStreamPacket) => void>();
  const pendingSaves = new Map<string, (saved: boolean) => void>();

  const emitChunkAndAck = (seq: number, bytes: Uint8Array, timestampMs: number) => {
    try {
      if (!suspended) {
        const packet: HostBridgeStreamPacket = { seq, bytes, timestampMs };
        if (streamListeners.size > 0) {
          for (const listener of streamListeners) {
            listener(packet);
          }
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
          | { type?: string; seq?: number; buffer?: ArrayBuffer; timestampMs?: number }
          | undefined;
        if (msg?.type === 'plotter:stream-batch' && msg.buffer instanceof ArrayBuffer) {
          emitChunkAndAck(msg.seq ?? 0, new Uint8Array(msg.buffer), msg.timestampMs ?? Date.now());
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
          if (!workbenchApi) {
            throw new Error('Plotter workbench API is not ready yet.');
          }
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
          result = { ok: true };
          break;
        }
        case 'suspendHardwareProbe': {
          suspended = true;
          result = { suspended: true, reason: String(params.reason ?? 'host-suspend') };
          break;
        }
        case 'resumeHardwareProbe': {
          suspended = false;
          result = { suspended: false };
          break;
        }
        case 'invokeTool': {
          const toolName = String(params.toolName ?? '');
          if (toolName === 'get_fft_peaks' || toolName === 'mambo_plotter_get_fft_report') {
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
                    executeTool?: (n: string, a: Record<string, unknown>) => Promise<unknown>;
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
        currentTheme = msg.theme;
        applyThemeClass(currentTheme);
        for (const cb of themeListeners) cb(currentTheme);
        attachBroadcastChannel(msg.broadcastChannel);
        return;
      }
      case 'plotter:theme': {
        currentTheme = msg.theme;
        applyThemeClass(currentTheme);
        for (const cb of themeListeners) cb(currentTheme);
        return;
      }
      case 'plotter:stream-batch': {
        const bytes = decodeBase64(msg.payloadBase64);
        emitChunkAndAck(msg.seq, bytes, msg.timestampMs);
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

  return {
    hostMode: 'vscode',
    stateStorage: {
      getItem: (name) => {
        const bag = vscodeApi.getState<Record<string, string>>() ?? {};
        return bag[name] ?? null;
      },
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
        return () => {
          streamListeners.delete(listener);
        };
      },
      ack: (seq) => {
        vscodeApi.postMessage({ type: 'plotter:ack', seq });
      },
    },
    saveFile: async ({ fileName, mimeType, content }) => {
      const requestId = `save-${++reqSeq}`;
      let bytes: Uint8Array;
      if (content instanceof Uint8Array) {
        bytes = content;
      } else if (typeof content === 'string') {
        bytes = new TextEncoder().encode(content);
      } else {
        bytes = new Uint8Array(await content.arrayBuffer());
      }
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
      vscodeApi.postMessage({ type: 'plotter:ready' });
    },
    initialTheme: currentTheme,
    onThemeChange: (listener) => {
      themeListeners.add(listener);
      return () => {
        themeListeners.delete(listener);
      };
    },
  };
}

const hostBridge = createUiHostBridge();
const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element in serial-plotter webview HTML.');
}
createRoot(container).render(
  <React.StrictMode>
    <PlotterWorkbench hostMode="vscode" hostBridge={hostBridge} />
  </React.StrictMode>
);
