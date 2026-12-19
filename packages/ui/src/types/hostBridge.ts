import type { ChannelStatistics, ThemeMode } from '@plotter/core';
import type { PanelId } from '../store/useAppStore';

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

export interface DecodedBatchPayload {
  timestamps: Float64Array;
  values: Float32Array;
  frameCount: number;
  channelCount: number;
  rawStream?: Uint8Array;
  droppedRawBytes?: number;
}

export interface RingBufferSnapshot {
  timestamps: Float64Array;
  values: Float32Array;
  frameCount: number;
  channelCount: number;
  physicalChannelCount: number;
}

export type RemoteWorkbenchAction =
  | 'startRecording'
  | 'stopRecording'
  | 'clearBuffers'
  | 'clearBuffer'
  | 'connect'
  | 'disconnect';

export interface RemoteActionRequest {
  action: RemoteWorkbenchAction;
  payload?: Record<string, unknown>;
}

export interface PlotterWorkbenchApi {
  getFftReport: () => FftReport;
  getChannelStats: () => ChannelStatistics[];
  loadElfBytes: (
    fileName: string,
    bytes: Uint8Array
  ) => Promise<{ symbolCount: number; rttAddress: number | null; elfId: string }>;
  pushStreamPacket: (packet: HostBridgeStreamPacket) => void;
  exportRingBufferSnapshot?: (maxPoints?: number) => RingBufferSnapshot;
  importRingBufferSnapshot?: (snap: RingBufferSnapshot) => void;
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

  // === 多原生标签协同扩展（全部可选，Standalone 100% 兼容） ===
  /** 当前 Webview 绑定的无框单面板 ID */
  singlePanel?: PanelId;
  /** 当前客户端唯一标识 */
  clientId?: string;
  /** 当前客户端是否为 Leader（采集与 Worker 主节点） */
  isLeader?: boolean;
  /** 监听 Leader 角色切换 */
  onLeaderChange?: (listener: (isLeader: boolean, leaderClientId: string) => void) => () => void;
  /** 请求宿主打开或聚焦某个原生仪器标签页 */
  openPanel?: (panelId: PanelId) => Promise<void> | void;
  /** 发布共享 Store 状态补丁给其他标签 */
  publishSharedState?: (patch: Record<string, unknown>) => void;
  /** 监听来自其他标签的共享 Store 状态补丁 */
  onSharedState?: (listener: (patch: Record<string, unknown>, senderClientId?: string) => void) => () => void;
  /** Leader 广播已解码的数据批次给 Follower */
  publishDecodedBatch?: (batch: DecodedBatchPayload) => void;
  /** Follower 监听来自 Leader 的已解码数据批次 */
  onDecodedBatch?: (listener: (batch: DecodedBatchPayload) => void) => () => void;
  /** Follower 请求 Leader 执行远端动作 */
  requestRemoteAction?: (
    action: RemoteWorkbenchAction,
    payload?: Record<string, unknown>
  ) => Promise<unknown> | void;
  /** Leader 监听来自 Follower 的远端动作请求 */
  onRemoteAction?: (
    listener: (req: RemoteActionRequest) => Promise<unknown> | unknown
  ) => () => void;
}
