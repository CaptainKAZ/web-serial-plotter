import type { ChannelStatistics, ThemeMode } from '@plotter/core';

export interface CustomStateStorage {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => void | Promise<void>;
  removeItem: (name: string) => void | Promise<void>;
}

export interface HostBridgeStreamPacket {
  seq: number;
  bytes: Uint8Array;
  timestampMs?: number;
}

export interface HostBridgeTransportAdapter {
  connect?: () => Promise<void> | void;
  disconnect?: () => Promise<void> | void;
  write?: (bytes: Uint8Array) => Promise<void> | void;
  onData?: (listener: (packet: HostBridgeStreamPacket) => void) => () => void;
  onDisconnect?: (listener: (reason?: string) => void) => () => void;
  ack?: (seq: number) => void;
  isConnected?: boolean;
}

export type FftWindowType = 'hann' | 'hamming' | 'blackman' | 'flattop' | 'rect';
export type FftTimeSource = 'browser' | 'channel';
export type FftTimestampUnit = 'us' | 'ms' | 's';
export type FftScaleMode = 'linear' | 'db';

export interface FftPeak {
  frequencyHz: number;
  amplitude: number;
  db: number;
  binIndex: number;
}

export interface FftChannelReport {
  channelIndex: number;
  name: string;
  color: string;
  frequencies: Float32Array;
  magnitudes: Float32Array;
  dbValues: Float32Array;
  peaks: FftPeak[];
  dcValue: number;
  maxMagnitude: number;
  minDb: number;
  maxDb: number;
}

export interface FftReport {
  sampleRateHz: number;
  fftSize: number;
  windowType: FftWindowType;
  timeSource: FftTimeSource;
  timestampChannel: number;
  timestampUnit: FftTimestampUnit;
  removeDc: boolean;
  scaleMode: FftScaleMode;
  nonMonotonicWarning: boolean;
  nonMonotonicCount: number;
  sampleCount: number;
  channels: FftChannelReport[];
}

export interface PlotterWorkbenchApi {
  getFftReport: () => FftReport;
  getChannelStats: () => ChannelStatistics[];
  loadElfBytes: (
    fileName: string,
    bytes: Uint8Array
  ) => Promise<{ symbolCount: number; rttAddress: number | null; elfId: string }>;
  pushStreamPacket: (packet: HostBridgeStreamPacket) => void;
}

export interface PlotterHostBridge {
  hostMode: 'standalone' | 'vscode';
  /** 可选：宿主持久化存储适配器（如 vscode.getState / setState） */
  stateStorage?: CustomStateStorage;
  /** 可选：宿主二进制数据流传输桥（外部推入数据 + ack(seq) 背压确认 + 下行 write） */
  transport?: HostBridgeTransportAdapter;
  /** 可选：外部注入 zephyr.elf 等固件字节流 */
  onLoadElf?: (
    listener: (payload: { fileName: string; bytes: Uint8Array }) => void
  ) => () => void;
  /** 可选：宿主保存文件回调（避免 VS Code Webview 沙盒拦截 <a download>） */
  saveFile?: (payload: {
    fileName: string;
    mimeType: string;
    content: string | Uint8Array | Blob;
  }) => Promise<boolean> | boolean | void;
  /** 可选：宿主请求连接回调 */
  requestConnect?: (dataSource: 'webserial' | 'rtt') => Promise<void> | void;
  /** 可选：状态变更通知 */
  notifyStatus?: (status: {
    isConnected: boolean;
    isRecording: boolean;
    sampleRateHz: number;
    bufferedPoints: number;
  }) => void;
  /** 可选：注册工作台编程 API（供 VS Code 扩展 / Webview 通信直接调用） */
  registerApi?: (api: PlotterWorkbenchApi) => void;
  /** 可选：初始主题与主题变更监听 */
  initialTheme?: ThemeMode;
  onThemeChange?: (listener: (theme: ThemeMode) => void) => () => void;
}
