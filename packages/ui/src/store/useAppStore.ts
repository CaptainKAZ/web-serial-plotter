import { availableSources, hardwareOnly } from '../sources';
import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type {
  ChannelConfig,
  DataSourceType,
  ElfMetadata,
  ElfSymbol,
  Locale,
  MonitoredSlot,
  ProtocolType,
  QuaternionMapping,
  RttConfig,
  RttControlBlockInfo,
  SerialConfig,
  SimulatedConfig,
  StoredElfMeta,
  ThemeMode,
} from '@plotter/core';
import { dictionaries, type TranslationSchema } from '../i18n/translations';
import type {
  CustomStateStorage,
  FftScaleMode,
  FftTimeSource,
  FftTimestampUnit,
  FftWindowType,
} from '../types/hostBridge';

export const SERIES_PALETTE = [
  '#2dd4bf', // ARES Teal
  '#fb923c', // ARES Orange
  '#38bdf8', // Sky Blue
  '#a78bfa', // Violet
  '#34d399', // Emerald
  '#fb7185', // Rose
  '#fbbf24', // Amber
  '#818cf8', // Indigo
  '#4ade80', // Green
  '#f472b6', // Pink
  '#22d3ee', // Cyan
  '#f97316', // Deep Orange
] as const;

export type PanelId = 'sidebar' | 'plot' | 'terminal' | 'quat' | 'xy' | 'xyz' | 'fft';

export interface FloatingRect {
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
}

export interface PanelWindowConfig {
  id: PanelId;
  visible: boolean;
  mode: 'docked' | 'floating';
  floatingRect: FloatingRect;
}

export interface VirtualChannelConfig {
  id: string;
  name: string;
  expression: string;
  color: string;
  enabled: boolean;
  error?: string | null;
}

export interface XyPairConfig {
  id: string;
  xChannel: number;
  yChannel: number;
  color: string;
  enabled: boolean;
}

export interface XyConfig {
  pairs: XyPairConfig[];
  trailLength: number; // 32 ~ 100000, default 2000
  lockAspect1To1: boolean; // default true
  autoFit: boolean;
  fadeTrail: boolean;
}

export interface XyzConfig {
  xChannel: number;
  yChannel: number;
  zChannel: number;
  trailLength: number; // default 3000
  autoNormalize: boolean;
  showGridBox: boolean;
}

export interface FftConfig {
  timeSource: FftTimeSource;
  timestampChannel: number;
  timestampUnit: FftTimestampUnit;
  hideTimestampInPlot: boolean;
  fftSize: number;
  windowType: FftWindowType;
  removeDc: boolean;
  scaleMode: FftScaleMode;
  selectedChannels: number[];
}

export const ALL_PANEL_IDS: PanelId[] = ['sidebar', 'plot', 'terminal', 'quat', 'xy', 'xyz', 'fft'];
export const DEFAULT_DOCK_ORDER: PanelId[] = ['sidebar', 'plot', 'terminal', 'quat', 'xy', 'xyz', 'fft'];

/**
 * 硬性契约：xy / xyz / fft 默认必须为 visible: false！
 * 仅保留原有的 sidebar / plot / terminal / quat 为 visible: true。
 */
export function createDefaultPanels(): Record<PanelId, PanelWindowConfig> {
  return {
    sidebar: {
      id: 'sidebar',
      visible: true,
      mode: 'docked',
      floatingRect: { x: 24, y: 68, width: 320, height: 620, zIndex: 21 },
    },
    plot: {
      id: 'plot',
      visible: true,
      mode: 'docked',
      floatingRect: { x: 360, y: 68, width: 760, height: 420, zIndex: 22 },
    },
    terminal: {
      id: 'terminal',
      visible: true,
      mode: 'docked',
      floatingRect: { x: 360, y: 500, width: 520, height: 300, zIndex: 23 },
    },
    quat: {
      id: 'quat',
      visible: true,
      mode: 'docked',
      floatingRect: { x: 840, y: 76, width: 380, height: 300, zIndex: 24 },
    },
    xy: {
      id: 'xy',
      visible: false,
      mode: 'docked',
      floatingRect: { x: 380, y: 92, width: 480, height: 400, zIndex: 25 },
    },
    xyz: {
      id: 'xyz',
      visible: false,
      mode: 'docked',
      floatingRect: { x: 420, y: 112, width: 520, height: 420, zIndex: 26 },
    },
    fft: {
      id: 'fft',
      visible: false,
      mode: 'docked',
      floatingRect: { x: 360, y: 140, width: 640, height: 360, zIndex: 27 },
    },
  };
}

export function createDefaultXyConfig(): XyConfig {
  return {
    pairs: [
      {
        id: 'pair-1',
        xChannel: 0,
        yChannel: 1,
        color: SERIES_PALETTE[0],
        enabled: true,
      },
    ],
    trailLength: 2000,
    lockAspect1To1: true,
    autoFit: true,
    fadeTrail: true,
  };
}

export function createDefaultQuatMapping(): QuaternionMapping {
  return {
    enabled: false,
    wChannel: 0,
    xChannel: 1,
    yChannel: 2,
    zChannel: 3,
    rotationMode: 'quat',
    rollChannel: -1,
    pitchChannel: -1,
    yawChannel: 3,
    eulerUnit: 'rad',
    posXChannel: -1,
    posYChannel: -1,
    posZChannel: -1,
    trailLength: 3000,
    showTriads: true,
    maxTriads: 24,
    autoNormalizePos: true,
  };
}

export function createDefaultXyzConfig(): XyzConfig {
  return {
    xChannel: 0,
    yChannel: 1,
    zChannel: 2,
    trailLength: 3000,
    autoNormalize: false,
    showGridBox: true,
  };
}

export function createDefaultFftConfig(): FftConfig {
  return {
    timeSource: 'browser',
    timestampChannel: 0,
    timestampUnit: 'us',
    hideTimestampInPlot: true,
    fftSize: 1024,
    windowType: 'hann',
    removeDc: true,
    scaleMode: 'db',
    selectedChannels: [],
  };
}

// 可插拔持久化存储适配器（默认 localStorage，VS Code Webview 可注入 vscode.getState / setState）
let customStorageAdapter: CustomStateStorage | null = null;

const noopStorage: StateStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

const delegatingStorage: StateStorage = {
  getItem: (name) => {
    if (customStorageAdapter) return customStorageAdapter.getItem(name);
    if (typeof localStorage !== 'undefined') return localStorage.getItem(name);
    return noopStorage.getItem(name);
  },
  setItem: (name, value) => {
    if (customStorageAdapter) return customStorageAdapter.setItem(name, value);
    if (typeof localStorage !== 'undefined') localStorage.setItem(name, value);
  },
  removeItem: (name) => {
    if (customStorageAdapter) return customStorageAdapter.removeItem(name);
    if (typeof localStorage !== 'undefined') localStorage.removeItem(name);
  },
};

export function setCustomStateStorage(storage: CustomStateStorage | null): void {
  customStorageAdapter = storage;
}

function detectInitialLocale(): Locale {
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
  }
  return 'zh-CN';
}

export interface AppStoreState {
  // Persisted User Preferences, Configurations & Window Layout
  locale: Locale;
  theme: ThemeMode;
  dataSource: DataSourceType;
  protocol: ProtocolType;
  customParserCode: string;
  maxBufferPoints: number;
  simConfig: SimulatedConfig;
  serialConfig: SerialConfig;
  rttConfig: RttConfig;
  aresSampleRateHz: number;
  terminalMode: 'str' | 'parsed' | 'hex';
  terminalEncoding: string;
  plotFollow: boolean;
  plotAutoY: boolean;
  plotShowCursors: boolean;
  plotTimeWindowSec: number;
  quatMapping: QuaternionMapping;
  savedSlotSymbolNames: string[];
  virtualChannels: VirtualChannelConfig[];
  xyConfig: XyConfig;
  xyzConfig: XyzConfig;
  fftConfig: FftConfig;
  panels: Record<PanelId, PanelWindowConfig>;
  dockOrder: PanelId[];
  maximizedPanelId: PanelId | null;
  topZIndex: number;

  // Runtime Transient State
  hostMode: 'standalone' | 'vscode';
  compactMode: boolean;
  draggingDockedPanelId: PanelId | null;
  isConnected: boolean;
  isRecording: boolean;
  statusText: string;
  sampleRateHz: number;
  bufferedPoints: number;
  channels: ChannelConfig[];
  latestValues: number[];
  maxMonitorSlots: number;
  monitoredSlots: MonitoredSlot[];
  elfSymbols: ElfSymbol[];
  elfMetadata: ElfMetadata | null;
  activeElfId: string | null;
  storedElfList: StoredElfMeta[];
  rttControlBlock: RttControlBlockInfo | null;
  commandPaletteOpen: boolean;
  mcpBridgeConnected: boolean;
  pendingPermissionPrompt: {
    needed: boolean;
    source?: DataSourceType;
    message?: string;
  };

  // Actions
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setDataSource: (ds: DataSourceType) => void;
  setProtocol: (proto: ProtocolType) => void;
  setCustomParserCode: (code: string) => void;
  setMaxBufferPoints: (pts: number) => void;
  updateSimConfig: (patch: Partial<SimulatedConfig>) => void;
  updateSerialConfig: (patch: Partial<SerialConfig>) => void;
  updateRttConfig: (patch: Partial<RttConfig>) => void;
  setAresSampleRateHz: (hz: number) => void;
  setTerminalMode: (mode: 'str' | 'parsed' | 'hex') => void;
  setTerminalEncoding: (enc: string) => void;
  setPlotFollow: (follow: boolean) => void;
  setPlotAutoY: (autoY: boolean) => void;
  setPlotShowCursors: (show: boolean) => void;
  setPlotTimeWindowSec: (sec: number) => void;
  updateQuatMapping: (patch: Partial<QuaternionMapping>) => void;
  setChannelVisibility: (index: number, visible: boolean) => void;
  setChannelColor: (index: number, color: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;

  // Virtual Channels Actions
  addVirtualChannel: (cfg?: Partial<Omit<VirtualChannelConfig, 'id'>>) => VirtualChannelConfig;
  updateVirtualChannel: (id: string, patch: Partial<VirtualChannelConfig>) => void;
  removeVirtualChannel: (id: string) => void;
  setVirtualChannels: (items: VirtualChannelConfig[]) => void;

  // XY / XYZ / FFT Actions
  updateXyConfig: (patch: Partial<XyConfig>) => void;
  addXyPair: (xChannel?: number, yChannel?: number) => void;
  updateXyPair: (id: string, patch: Partial<XyPairConfig>) => void;
  removeXyPair: (id: string) => void;
  updateXyzConfig: (patch: Partial<XyzConfig>) => void;
  updateFftConfig: (patch: Partial<FftConfig>) => void;

  // Sub-Window Management Actions
  togglePanelVisible: (id: PanelId) => void;
  setPanelVisible: (id: PanelId, visible: boolean) => void;
  togglePanelFloat: (id: PanelId) => void;
  togglePanelMaximize: (id: PanelId) => void;
  updatePanelFloatingRect: (id: PanelId, patch: Partial<FloatingRect>) => void;
  bringPanelToFront: (id: PanelId) => void;
  swapDockedPanels: (sourceId: PanelId, targetId: PanelId) => void;
  setDraggingDockedPanelId: (id: PanelId | null) => void;
  resetWorkspaceLayout: () => void;

  setRuntimePatch: (
    patch: Partial<
      Pick<
        AppStoreState,
        | 'hostMode'
        | 'compactMode'
        | 'isConnected'
        | 'isRecording'
        | 'statusText'
        | 'sampleRateHz'
        | 'bufferedPoints'
        | 'channels'
        | 'latestValues'
        | 'maxMonitorSlots'
        | 'monitoredSlots'
        | 'elfSymbols'
        | 'elfMetadata'
        | 'activeElfId'
        | 'storedElfList'
        | 'rttControlBlock'
        | 'savedSlotSymbolNames'
        | 'mcpBridgeConnected'
        | 'pendingPermissionPrompt'
        | 'plotFollow'
      >
    >
  ) => void;
}

const DEFAULT_CUSTOM_PARSER = `// (uint8ArrayData) => ({ values: number[], frameByteLength: number }) | null
const text = new TextDecoder().decode(data);
const idx = text.indexOf('\\n');
if (idx === -1) return null;
const line = text.slice(0, idx).trim();
const values = line.split(/[,\\s]+/).map(Number).filter(Number.isFinite);
return { values, frameByteLength: idx + 1 };`;

function mergePanelsSafe(
  persistedPanels: unknown,
  currentPanels: Record<PanelId, PanelWindowConfig>
): Record<PanelId, PanelWindowConfig> {
  const defaults = createDefaultPanels();
  const src =
    persistedPanels && typeof persistedPanels === 'object'
      ? (persistedPanels as Partial<Record<PanelId, Partial<PanelWindowConfig>>>)
      : {};
  const merged = { ...currentPanels };
  for (const id of ALL_PANEL_IDS) {
    const def = defaults[id];
    const saved = src[id];
    if (!saved || typeof saved !== 'object') {
      // 旧版存档缺少的新面板（xy / xyz / fft）保持默认隐藏！
      merged[id] = { ...def, visible: id === 'xy' || id === 'xyz' || id === 'fft' ? false : def.visible };
      continue;
    }
    merged[id] = {
      id,
      visible: typeof saved.visible === 'boolean' ? saved.visible : def.visible,
      mode: saved.mode === 'floating' ? 'floating' : 'docked',
      floatingRect: {
        x: typeof saved.floatingRect?.x === 'number' ? saved.floatingRect.x : def.floatingRect.x,
        y: typeof saved.floatingRect?.y === 'number' ? saved.floatingRect.y : def.floatingRect.y,
        width:
          typeof saved.floatingRect?.width === 'number'
            ? saved.floatingRect.width
            : def.floatingRect.width,
        height:
          typeof saved.floatingRect?.height === 'number'
            ? saved.floatingRect.height
            : def.floatingRect.height,
        zIndex:
          typeof saved.floatingRect?.zIndex === 'number'
            ? saved.floatingRect.zIndex
            : def.floatingRect.zIndex,
      },
    };
  }
  return merged;
}

function mergeDockOrderSafe(persistedOrder: unknown): PanelId[] {
  const valid = new Set<PanelId>(ALL_PANEL_IDS);
  const out: PanelId[] = [];
  if (Array.isArray(persistedOrder)) {
    for (const item of persistedOrder) {
      if (typeof item === 'string' && valid.has(item as PanelId) && !out.includes(item as PanelId)) {
        out.push(item as PanelId);
      }
    }
  }
  for (const id of DEFAULT_DOCK_ORDER) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

let virtualIdSeq = 1;
let pairIdSeq = 2;

export const useAppStore = create<AppStoreState>()(
  persist(
    (set, get) => ({
      locale: detectInitialLocale(),
      theme: 'dark',
      dataSource: hardwareOnly ? 'webserial' : 'simulated',
      protocol: 'default',
      customParserCode: DEFAULT_CUSTOM_PARSER,
      maxBufferPoints: 120_000,
      simConfig: {
        numChannels: 4,
        frequencyHz: 100,
        amplitude: 1.0,
        noiseLevel: 0.02,
      },
      serialConfig: {
        baudRate: 115200,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        flowControl: 'none',
        bufferSize: 16384,
      },
      rttConfig: {
        probeType: 'stlink',
        swdClockHz: 4_000_000,
        scanMode: 'auto-elf',
        ramStartAddress: 0x2000_0000,
        ramScanSize: 128 * 1024,
        upChannel: 0,
        downChannel: 0,
        pollIntervalMs: 1,
      },
      aresSampleRateHz: 200,
      terminalMode: 'str',
      terminalEncoding: 'utf-8',
      plotFollow: true,
      plotAutoY: true,
      plotShowCursors: false,
      plotTimeWindowSec: 5.0,
      quatMapping: createDefaultQuatMapping(),
      savedSlotSymbolNames: [],
      virtualChannels: [],
      xyConfig: createDefaultXyConfig(),
      xyzConfig: createDefaultXyzConfig(),
      fftConfig: createDefaultFftConfig(),
      panels: createDefaultPanels(),
      dockOrder: [...DEFAULT_DOCK_ORDER],
      maximizedPanelId: null,
      topZIndex: 30,

      hostMode: 'standalone',
      compactMode: false,
      draggingDockedPanelId: null,
      isConnected: false,
      isRecording: false,
      statusText: '',
      sampleRateHz: 0,
      bufferedPoints: 0,
      channels: [],
      latestValues: [],
      maxMonitorSlots: 10,
      monitoredSlots: [],
      elfSymbols: [],
      elfMetadata: null,
      activeElfId: null,
      storedElfList: [],
      rttControlBlock: null,
      commandPaletteOpen: false,
      mcpBridgeConnected: false,
      pendingPermissionPrompt: { needed: false },

      setLocale: (locale) => set({ locale }),
      toggleLocale: () => set({ locale: get().locale === 'zh-CN' ? 'en-US' : 'zh-CN' }),
      setTheme: (theme) => set({ theme }),
      toggleTheme: () => set({ theme: get().theme === 'dark' ? 'light' : 'dark' }),
      setDataSource: (dataSource) => {
        if (availableSources.includes(dataSource)) set({ dataSource });
      },
      setProtocol: (protocol) => {
        const isBinaryProto = protocol === 'justfloat' || protocol === 'aresplot';
        const curMode = get().terminalMode;
        const nextMode = isBinaryProto
          ? curMode === 'hex'
            ? 'hex'
            : 'parsed'
          : curMode === 'parsed'
            ? 'str'
            : curMode;
        set({ protocol, terminalMode: nextMode });
      },
      setCustomParserCode: (customParserCode) => set({ customParserCode }),
      setMaxBufferPoints: (pts) => {
        const clamped = Math.max(1000, Math.min(2_000_000, Math.floor(pts || 120_000)));
        set({ maxBufferPoints: clamped });
      },
      updateSimConfig: (patch) => set({ simConfig: { ...get().simConfig, ...patch } }),
      updateSerialConfig: (patch) => set({ serialConfig: { ...get().serialConfig, ...patch } }),
      updateRttConfig: (patch) => set({ rttConfig: { ...get().rttConfig, ...patch } }),
      setAresSampleRateHz: (aresSampleRateHz) => set({ aresSampleRateHz }),
      setTerminalMode: (terminalMode) => set({ terminalMode }),
      setTerminalEncoding: (terminalEncoding) => set({ terminalEncoding }),
      setPlotFollow: (plotFollow) => set({ plotFollow }),
      setPlotAutoY: (plotAutoY) => set({ plotAutoY }),
      setPlotShowCursors: (plotShowCursors) => set({ plotShowCursors }),
      setPlotTimeWindowSec: (sec) =>
        set({ plotTimeWindowSec: Math.max(0.05, Math.min(600, sec)) }),
      updateQuatMapping: (patch) => {
        const cur = { ...createDefaultQuatMapping(), ...get().quatMapping };
        const merged: QuaternionMapping = { ...cur, ...patch };
        merged.trailLength = Math.max(
          64,
          Math.min(100_000, Math.floor(merged.trailLength ?? 3000))
        );
        merged.maxTriads = Math.max(8, Math.min(120, Math.floor(merged.maxTriads ?? 24)));
        set({ quatMapping: merged });
      },
      setChannelVisibility: (index, visible) => {
        const channels = get().channels.map((ch) =>
          ch.index === index ? { ...ch, visible } : ch
        );
        set({ channels });
      },
      setChannelColor: (index, color) => {
        const channels = get().channels.map((ch) =>
          ch.index === index ? { ...ch, color } : ch
        );
        set({ channels });
      },
      setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

      // Virtual Channels
      addVirtualChannel: (cfg) => {
        const list = get().virtualChannels;
        const item: VirtualChannelConfig = {
          id: `vch-${Date.now()}-${virtualIdSeq++}`,
          name: cfg?.name || `MATH${list.length + 1}`,
          expression: cfg?.expression ?? 'ch1 + ch2',
          color: cfg?.color || SERIES_PALETTE[(list.length + 4) % SERIES_PALETTE.length],
          enabled: cfg?.enabled ?? true,
          error: cfg?.error ?? null,
        };
        set({ virtualChannels: [...list, item] });
        return item;
      },
      updateVirtualChannel: (id, patch) => {
        set({
          virtualChannels: get().virtualChannels.map((vc) =>
            vc.id === id ? { ...vc, ...patch } : vc
          ),
        });
      },
      removeVirtualChannel: (id) => {
        set({
          virtualChannels: get().virtualChannels.filter((vc) => vc.id !== id),
        });
      },
      setVirtualChannels: (virtualChannels) => set({ virtualChannels }),

      // XY / XYZ / FFT
      updateXyConfig: (patch) => {
        const cur = get().xyConfig;
        const nextTrail =
          patch.trailLength !== undefined
            ? Math.max(32, Math.min(100_000, Math.floor(patch.trailLength || 2000)))
            : cur.trailLength;
        set({ xyConfig: { ...cur, ...patch, trailLength: nextTrail } });
      },
      addXyPair: (xChannel = 0, yChannel = 1) => {
        const cur = get().xyConfig;
        const nextPair: XyPairConfig = {
          id: `pair-${Date.now()}-${pairIdSeq++}`,
          xChannel,
          yChannel,
          color: SERIES_PALETTE[cur.pairs.length % SERIES_PALETTE.length],
          enabled: true,
        };
        set({ xyConfig: { ...cur, pairs: [...cur.pairs, nextPair] } });
      },
      updateXyPair: (id, patch) => {
        const cur = get().xyConfig;
        set({
          xyConfig: {
            ...cur,
            pairs: cur.pairs.map((p) => (p.id === id ? { ...p, ...patch } : p)),
          },
        });
      },
      removeXyPair: (id) => {
        const cur = get().xyConfig;
        if (cur.pairs.length <= 1) return;
        set({
          xyConfig: {
            ...cur,
            pairs: cur.pairs.filter((p) => p.id !== id),
          },
        });
      },
      updateXyzConfig: (patch) => {
        const cur = get().xyzConfig;
        const nextTrail =
          patch.trailLength !== undefined
            ? Math.max(32, Math.min(100_000, Math.floor(patch.trailLength || 3000)))
            : cur.trailLength;
        set({ xyzConfig: { ...cur, ...patch, trailLength: nextTrail } });
      },
      updateFftConfig: (patch) => {
        const cur = get().fftConfig;
        const nextSize =
          patch.fftSize !== undefined
            ? Math.max(256, Math.min(8192, 1 << Math.round(Math.log2(patch.fftSize || 1024))))
            : cur.fftSize;
        set({ fftConfig: { ...cur, ...patch, fftSize: nextSize } });
      },

      // Window Management
      togglePanelVisible: (id) => {
        const panels = get().panels;
        const cur = panels[id];
        if (!cur) return;
        get().setPanelVisible(id, !cur.visible);
      },

      setPanelVisible: (id, visible) => {
        const st = get();
        const cur = st.panels[id];
        if (!cur) return;
        const nextZ = visible ? st.topZIndex + 1 : st.topZIndex;
        set({
          topZIndex: nextZ,
          maximizedPanelId: !visible && st.maximizedPanelId === id ? null : st.maximizedPanelId,
          panels: {
            ...st.panels,
            [id]: {
              ...cur,
              visible,
              floatingRect: visible
                ? { ...cur.floatingRect, zIndex: nextZ }
                : cur.floatingRect,
            },
          },
        });
      },

      togglePanelFloat: (id) => {
        const st = get();
        const cur = st.panels[id];
        if (!cur) return;
        const nextMode = cur.mode === 'docked' ? 'floating' : 'docked';
        const nextZ = st.topZIndex + 1;
        set({
          topZIndex: nextZ,
          maximizedPanelId: st.maximizedPanelId === id ? null : st.maximizedPanelId,
          panels: {
            ...st.panels,
            [id]: {
              ...cur,
              visible: true,
              mode: nextMode,
              floatingRect: { ...cur.floatingRect, zIndex: nextZ },
            },
          },
        });
      },

      togglePanelMaximize: (id) => {
        const st = get();
        const cur = st.panels[id];
        if (!cur) return;
        const nextMax = st.maximizedPanelId === id ? null : id;
        const nextZ = st.topZIndex + 1;
        set({
          topZIndex: nextZ,
          maximizedPanelId: nextMax,
          panels: {
            ...st.panels,
            [id]: {
              ...cur,
              visible: true,
              floatingRect: { ...cur.floatingRect, zIndex: nextZ },
            },
          },
        });
      },

      updatePanelFloatingRect: (id, patch) => {
        const cur = get().panels[id];
        if (!cur) return;
        set({
          panels: {
            ...get().panels,
            [id]: {
              ...cur,
              floatingRect: { ...cur.floatingRect, ...patch },
            },
          },
        });
      },

      bringPanelToFront: (id) => {
        const st = get();
        const cur = st.panels[id];
        if (!cur) return;
        if (cur.floatingRect.zIndex === st.topZIndex) return;
        const nextZ = st.topZIndex + 1;
        set({
          topZIndex: nextZ,
          panels: {
            ...st.panels,
            [id]: {
              ...cur,
              floatingRect: { ...cur.floatingRect, zIndex: nextZ },
            },
          },
        });
      },

      swapDockedPanels: (sourceId, targetId) => {
        if (sourceId === targetId) return;
        const order = [...get().dockOrder];
        const i = order.indexOf(sourceId);
        const j = order.indexOf(targetId);
        if (i === -1 || j === -1) return;
        [order[i], order[j]] = [order[j], order[i]];
        set({ dockOrder: order, draggingDockedPanelId: null });
      },

      setDraggingDockedPanelId: (draggingDockedPanelId) => set({ draggingDockedPanelId }),

      resetWorkspaceLayout: () =>
        set({
          panels: createDefaultPanels(),
          dockOrder: [...DEFAULT_DOCK_ORDER],
          maximizedPanelId: null,
          topZIndex: 30,
        }),

      setRuntimePatch: (patch) => set(patch),
    }),
    {
      name: 'wsp.v2.settings',
      version: 4,
      storage: createJSONStorage(() => delegatingStorage),
      migrate: (persistedState: unknown, version: number) => {
        const st = (persistedState as Record<string, unknown>) || {};
        if (version < 2) {
          st.quatMapping = createDefaultQuatMapping();
        }
        // Always default Follow & Auto-Y to enabled on fresh boot
        st.plotFollow = true;
        st.plotAutoY = true;
        return st as unknown as AppStoreState;
      },
      merge: (persistedState, currentState) => {
        const p =
          persistedState && typeof persistedState === 'object'
            ? (persistedState as Partial<AppStoreState>)
            : {};
        const defXy = createDefaultXyConfig();
        const defQuat = createDefaultQuatMapping();
        const defXyz = createDefaultXyzConfig();
        const defFft = createDefaultFftConfig();

        return {
          ...currentState,
          ...p,
          dataSource: p.dataSource && availableSources.includes(p.dataSource)
            ? p.dataSource : currentState.dataSource,
          simConfig: { ...currentState.simConfig, ...(p.simConfig || {}) },
          serialConfig: { ...currentState.serialConfig, ...(p.serialConfig || {}) },
          rttConfig: { ...currentState.rttConfig, ...(p.rttConfig || {}) },
          quatMapping: {
            ...defQuat,
            ...currentState.quatMapping,
            ...(p.quatMapping || {}),
          },
          virtualChannels: Array.isArray(p.virtualChannels) ? p.virtualChannels : [],
          xyConfig: {
            ...defXy,
            ...(p.xyConfig || {}),
            pairs:
              Array.isArray(p.xyConfig?.pairs) && p.xyConfig.pairs.length > 0
                ? p.xyConfig.pairs
                : defXy.pairs,
          },
          xyzConfig: {
            ...defXyz,
            ...(p.xyzConfig || {}),
          },
          fftConfig: {
            ...defFft,
            ...(p.fftConfig || {}),
            selectedChannels: Array.isArray(p.fftConfig?.selectedChannels)
              ? p.fftConfig.selectedChannels
              : [],
          },
          panels: mergePanelsSafe(p.panels, currentState.panels),
          dockOrder: mergeDockOrderSafe(p.dockOrder),
          plotFollow: true,
          plotAutoY: true,
        };
      },
      partialize: (state) => ({
        locale: state.locale,
        theme: state.theme,
        dataSource: state.dataSource,
        protocol: state.protocol,
        customParserCode: state.customParserCode,
        maxBufferPoints: state.maxBufferPoints,
        simConfig: state.simConfig,
        serialConfig: state.serialConfig,
        rttConfig: state.rttConfig,
        aresSampleRateHz: state.aresSampleRateHz,
        terminalMode: state.terminalMode,
        terminalEncoding: state.terminalEncoding,
        plotTimeWindowSec: state.plotTimeWindowSec,
        quatMapping: state.quatMapping,
        savedSlotSymbolNames: state.savedSlotSymbolNames,
        virtualChannels: state.virtualChannels,
        xyConfig: state.xyConfig,
        xyzConfig: state.xyzConfig,
        fftConfig: state.fftConfig,
        panels: state.panels,
        dockOrder: state.dockOrder,
      }),
    }
  )
);

export function evaluateCaptureReadiness(state: {
  isRecording: boolean;
  dataSource: DataSourceType;
  isConnected: boolean;
  protocol: ProtocolType;
  monitoredSlotsCount: number;
  customParserCode: string;
  simConfig: SimulatedConfig;
  maxBufferPoints: number;
  locale: Locale;
  hostMode?: 'standalone' | 'vscode';
}): { canToggle: boolean; reason: string } {
  const isZh = state.locale === 'zh-CN';
  if (state.isRecording) {
    return {
      canToggle: true,
      reason: isZh ? '状态：正在采集中...' : 'Status: Capturing live data...',
    };
  }

  if (!Number.isFinite(state.maxBufferPoints) || state.maxBufferPoints < 1000) {
    return {
      canToggle: false,
      reason: isZh ? '状态：最大缓冲点数需 ≥ 1000' : 'Status: Max buffer points must be ≥ 1000',
    };
  }

  if (state.dataSource === 'simulated') {
    const { numChannels, frequencyHz, amplitude } = state.simConfig;
    if (
      !Number.isFinite(numChannels) ||
      numChannels < 1 ||
      !Number.isFinite(frequencyHz) ||
      frequencyHz < 1 ||
      !Number.isFinite(amplitude) ||
      amplitude <= 0
    ) {
      return {
        canToggle: false,
        reason: isZh ? '状态：请填写有效的模拟通道数、频率与幅值' : 'Status: Invalid simulation parameters',
      };
    }
    return {
      canToggle: true,
      reason: isZh ? '状态：模拟源已就绪' : 'Status: Simulated generator ready',
    };
  }

  if (!state.isConnected) {
    return {
      canToggle: false,
      reason:
        state.dataSource === 'webserial'
          ? isZh
            ? '状态：请先连接串口设备'
            : 'Status: Connect serial port first'
          : isZh
            ? '状态：请先连接调试器并锁定 RTT'
            : 'Status: Connect debugger & lock RTT first',
    };
  }

  if (state.protocol === 'aresplot' && state.monitoredSlotsCount === 0) {
    return {
      canToggle: false,
      reason: isZh
        ? '状态：请先加载 ELF 并添加至少 1 个监控变量'
        : 'Status: Load ELF & add ≥ 1 monitored variable',
    };
  }

  if (state.protocol === 'custom' && !state.customParserCode.trim()) {
    return {
      canToggle: false,
      reason: isZh
        ? '状态：请填写自定义解析器代码'
        : 'Status: Custom parser code cannot be empty',
    };
  }

  return {
    canToggle: true,
    reason: isZh ? '状态：设备与参数已就绪' : 'Status: Device & parameters ready',
  };
}

export function useT(): TranslationSchema {
  const locale = useAppStore((s) => s.locale);
  return dictionaries[locale];
}
