export type PlotterTheme = 'dark' | 'light';

export type PlotterPanelId = 'sidebar' | 'plot' | 'terminal' | 'quat' | 'xy' | 'xyz' | 'fft';

export interface BackpressureStats {
  inFlightBatches: number;
  droppedRawBytes: number;
  totalIngestedBytes: number;
}

export interface LoadElfResult {
  rttAddress: number | null;
  symbolCount: number;
}

/**
 * Strongly-typed public cross-extension API exported by `captainkaz.serial-plotter-vscode`.
 * Consumers retrieve it via:
 * `const api = vscode.extensions.getExtension('captainkaz.serial-plotter-vscode')?.exports as SerialPlotterExtensionApi;`
 */
export interface SerialPlotterExtensionApi {
  openWorkbench(opts?: { viewColumn?: 'beside' | 'active'; autoConnectRtt?: boolean }): Promise<void>;
  openPanel?(panelId: PlotterPanelId, opts?: { viewColumn?: 'beside' | 'active' }): Promise<void>;
  loadElf(elfBytes: Uint8Array, fileName: string): Promise<{ rttAddress: number | null; symbolCount: number }>;
  ingestExternalStream(chunk: Uint8Array, timestampMs?: number): void;
  suspendHardwareProbe(reason: string): Promise<void>;
  resumeHardwareProbe(): Promise<void>;
  invokeTool(toolName: string, args: Record<string, unknown>): Promise<unknown>;
  getBackpressureStats(): { inFlightBatches: number; droppedRawBytes: number; totalIngestedBytes: number };
  openSession?(options?: { mode?: string; board?: string; baudRate?: number }): Promise<unknown>;
  configureMathViews?(config: Record<string, unknown>): Promise<unknown>;
  getChannelStats?(channels?: string[]): Promise<unknown>;
  getFftReport?(channel?: string, options?: Record<string, unknown>): Promise<unknown>;
  getStatus?(): Promise<{
    connected: boolean;
    hardwareConnected?: boolean;
    openedProbeCount?: number;
    mode?: string;
    probeLocked?: boolean;
    elfLoaded?: string;
  }>;
}

export interface EncodedDecodedBatch {
  timestampsBase64: string;
  valuesBase64: string;
  frameCount: number;
  channelCount: number;
  rawStreamBase64?: string;
  droppedRawBytes?: number;
}

export interface EncodedRingBufferSnapshot {
  timestampsBase64: string;
  valuesBase64: string;
  frameCount: number;
  channelCount: number;
  physicalChannelCount: number;
}

export type RemoteActionName =
  | 'startRecording'
  | 'stopRecording'
  | 'clearBuffers'
  | 'clearBuffer'
  | 'connect'
  | 'disconnect';

/**
 * Host -> Webview protocol messages.
 */
export type HostToWebviewMessage =
  | {
      type: 'plotter:init';
      sessionId: string;
      clientId: string;
      panelId: PlotterPanelId;
      leaderClientId: string;
      isLeader: boolean;
      theme: PlotterTheme;
      broadcastChannel: string;
      sharedState?: Record<string, unknown>;
      autoConnectRtt?: boolean;
    }
  | {
      type: 'plotter:theme';
      theme: PlotterTheme;
    }
  | {
      type: 'plotter:leader-change';
      leaderClientId: string;
      isLeader: boolean;
    }
  | {
      type: 'plotter:shared-state';
      senderClientId: string;
      patch: Record<string, unknown>;
    }
  | {
      type: 'plotter:decoded-batch';
      batch: EncodedDecodedBatch;
    }
  | {
      type: 'plotter:stream-batch';
      seq: number;
      payloadBase64: string;
      byteLength: number;
      timestampMs: number;
      droppedRawBytes: number;
    }
  | {
      type: 'plotter:rpc-request';
      requestId: string;
      method:
        | 'loadElf'
        | 'connectRtt'
        | 'exportCsv'
        | 'suspendHardwareProbe'
        | 'resumeHardwareProbe'
        | 'getHardwareStatus'
        | 'invokeTool'
        | 'exportSnapshot'
        | 'importSnapshot'
        | 'remoteAction';
      params: Record<string, unknown>;
    }
  | {
      type: 'plotter:save-file-result';
      requestId: string;
      ok: boolean;
      savedUri?: string;
      canceled?: boolean;
      error?: string;
    }
  | {
      type: 'plotter:open-elf-result';
      requestId: string;
      ok: boolean;
      fileName?: string;
      payloadBase64?: string;
      canceled?: boolean;
      error?: string;
    };

/**
 * Webview -> Host protocol messages.
 */
export type WebviewToHostMessage =
  | {
      type: 'plotter:ready';
      sessionId?: string;
      clientId?: string;
      panelId?: PlotterPanelId;
    }
  | {
      type: 'plotter:ack';
      seq: number;
    }
  | {
      type: 'plotter:open-panel';
      panelId: PlotterPanelId;
    }
  | {
      type: 'plotter:shared-state';
      patch: Record<string, unknown>;
    }
  | {
      type: 'plotter:decoded-batch';
      batch: EncodedDecodedBatch;
    }
  | {
      type: 'plotter:remote-action';
      action: RemoteActionName;
      payload?: Record<string, unknown>;
    }
  | {
      type: 'plotter:rpc-response';
      requestId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
    }
  | {
      type: 'plotter:save-file';
      requestId: string;
      defaultName: string;
      content: string;
      encoding: 'utf8' | 'base64';
      mimeType?: string;
      filters?: Record<string, string[]>;
    }
  | {
      type: 'plotter:open-elf';
      requestId: string;
    };

export interface PlotterSaveFileRequest {
  defaultName: string;
  data: string | Uint8Array;
  mimeType?: string;
  filters?: Record<string, string[]>;
}

export interface PlotterSaveFileResult {
  saved: boolean;
  canceled?: boolean;
  uri?: string;
  error?: string;
}

/**
 * Legacy host bridge contract kept for backward compatibility.
 */
export interface PlotterHostBridge {
  readonly mode: 'vscode';
  readonly sessionId: string;
  readonly broadcastChannelName: string;
  getInitialTheme(): PlotterTheme;
  onThemeChange(listener: (theme: PlotterTheme) => void): () => void;
  onStreamChunk(listener: (chunk: Uint8Array, timestampMs: number) => void): () => void;
  saveFile(request: PlotterSaveFileRequest): Promise<PlotterSaveFileResult>;
  openElfDialog(): Promise<{ fileName: string; bytes: Uint8Array } | null>;
}
