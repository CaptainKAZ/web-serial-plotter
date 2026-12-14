import { create } from 'zustand';
import { persist } from 'zustand/middleware';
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
} from '../core/types';
import { dictionaries, type TranslationSchema } from '../i18n/translations';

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

export type PanelId = 'sidebar' | 'plot' | 'terminal' | 'quat';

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

export const DEFAULT_DOCK_ORDER: PanelId[] = ['sidebar', 'plot', 'terminal', 'quat'];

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
  };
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
  terminalMode: 'str' | 'hex';
  terminalEncoding: string;
  plotFollow: boolean;
  plotAutoY: boolean;
  plotShowCursors: boolean;
  plotTimeWindowSec: number;
  quatMapping: QuaternionMapping;
  savedSlotSymbolNames: string[];
  panels: Record<PanelId, PanelWindowConfig>;
  dockOrder: PanelId[];
  maximizedPanelId: PanelId | null;
  topZIndex: number;

  // Runtime Transient State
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
  setTerminalMode: (mode: 'str' | 'hex') => void;
  setTerminalEncoding: (enc: string) => void;
  setPlotFollow: (follow: boolean) => void;
  setPlotAutoY: (autoY: boolean) => void;
  setPlotShowCursors: (show: boolean) => void;
  setPlotTimeWindowSec: (sec: number) => void;
  updateQuatMapping: (patch: Partial<QuaternionMapping>) => void;
  setChannelVisibility: (index: number, visible: boolean) => void;
  setChannelColor: (index: number, color: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;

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

  setRuntimePatch: (patch: Partial<AppStoreState>) => void;
}

export const useAppStore = create<AppStoreState>()(
  persist(
    (set, get) => ({
      locale: detectInitialLocale(),
      theme: 'dark',
      dataSource: 'simulated',
      protocol: 'default',
      customParserCode:
        '// Example: comma-separated ASCII line\nconst idx = uint8ArrayData.indexOf(10);\nif (idx === -1) return { values: null, frameByteLength: 0 };\nconst text = new TextDecoder().decode(uint8ArrayData.subarray(0, idx)).trim();\nconst values = text.split(",").map(Number).filter(Number.isFinite);\nreturn { values, frameByteLength: idx + 1 };',
      maxBufferPoints: 120_000,
      simConfig: {
        numChannels: 4,
        frequencyHz: 1000,
        amplitude: 1.0,
        noiseLevel: 0.04,
      },
      serialConfig: {
        baudRate: 115200,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        flowControl: 'none',
        bufferSize: 32768,
      },
      rttConfig: {
        probeType: 'stlink',
        swdClockHz: 4_000_000,
        scanMode: 'auto-elf',
        ramStartAddress: 0x2000_0000,
        ramScanSize: 128 * 1024,
        upChannel: 0,
        downChannel: 0,
        pollIntervalMs: 2,
      },
      aresSampleRateHz: 200,
      terminalMode: 'str',
      terminalEncoding: 'utf-8',
      plotFollow: true,
      plotAutoY: true,
      plotShowCursors: false,
      plotTimeWindowSec: 5,
      quatMapping: {
        enabled: false,
        wChannel: 0,
        xChannel: 1,
        yChannel: 2,
        zChannel: 3,
      },
      savedSlotSymbolNames: [],
      panels: createDefaultPanels(),
      dockOrder: [...DEFAULT_DOCK_ORDER],
      maximizedPanelId: null,
      topZIndex: 30,

      // Runtime state
      draggingDockedPanelId: null,
      isConnected: false,
      isRecording: false,
      statusText: 'Idle',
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
      setDataSource: (dataSource) => set({ dataSource }),
      setProtocol: (protocol) => set({ protocol }),
      setCustomParserCode: (customParserCode) => set({ customParserCode }),
      setMaxBufferPoints: (maxBufferPoints) =>
        set({ maxBufferPoints: Math.max(1000, Math.min(5_000_000, Math.floor(maxBufferPoints))) }),
      updateSimConfig: (patch) => set({ simConfig: { ...get().simConfig, ...patch } }),
      updateSerialConfig: (patch) => set({ serialConfig: { ...get().serialConfig, ...patch } }),
      updateRttConfig: (patch) => set({ rttConfig: { ...get().rttConfig, ...patch } }),
      setAresSampleRateHz: (aresSampleRateHz) => set({ aresSampleRateHz }),
      setTerminalMode: (terminalMode) => set({ terminalMode }),
      setTerminalEncoding: (terminalEncoding) => set({ terminalEncoding }),
      setPlotFollow: (plotFollow) => set({ plotFollow }),
      setPlotAutoY: (plotAutoY) => set({ plotAutoY }),
      setPlotShowCursors: (plotShowCursors) => set({ plotShowCursors }),
      setPlotTimeWindowSec: (plotTimeWindowSec) =>
        set({ plotTimeWindowSec: Math.max(0.1, Math.min(300, plotTimeWindowSec)) }),
      updateQuatMapping: (patch) => set({ quatMapping: { ...get().quatMapping, ...patch } }),
      setChannelVisibility: (index, visible) =>
        set({
          channels: get().channels.map((ch) => (ch.index === index ? { ...ch, visible } : ch)),
        }),
      setChannelColor: (index, color) =>
        set({
          channels: get().channels.map((ch) => (ch.index === index ? { ...ch, color } : ch)),
        }),
      setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

      togglePanelVisible: (id) => {
        const cur = get().panels[id];
        const nextVis = !cur.visible;
        set({
          panels: {
            ...get().panels,
            [id]: { ...cur, visible: nextVis },
          },
          maximizedPanelId: !nextVis && get().maximizedPanelId === id ? null : get().maximizedPanelId,
        });
      },

      setPanelVisible: (id, visible) => {
        const cur = get().panels[id];
        set({
          panels: {
            ...get().panels,
            [id]: { ...cur, visible },
          },
          maximizedPanelId: !visible && get().maximizedPanelId === id ? null : get().maximizedPanelId,
        });
      },

      togglePanelFloat: (id) => {
        const st = get();
        const cur = st.panels[id];
        const nextMode = cur.mode === 'docked' ? 'floating' : 'docked';
        const nextZ = st.topZIndex + 1;

        // Place floating window smartly within current viewport bounds
        const maxW = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const maxH = typeof window !== 'undefined' ? window.innerHeight : 800;
        const w = Math.min(cur.floatingRect.width, maxW - 40);
        const h = Math.min(cur.floatingRect.height, maxH - 90);
        const x = Math.max(16, Math.min(cur.floatingRect.x, maxW - w - 16));
        const y = Math.max(60, Math.min(cur.floatingRect.y, maxH - h - 16));

        set({
          topZIndex: nextZ,
          maximizedPanelId: st.maximizedPanelId === id ? null : st.maximizedPanelId,
          panels: {
            ...st.panels,
            [id]: {
              ...cur,
              visible: true,
              mode: nextMode,
              floatingRect: { x, y, width: w, height: h, zIndex: nextZ },
            },
          },
        });
      },

      togglePanelMaximize: (id) => {
        set({ maximizedPanelId: get().maximizedPanelId === id ? null : id });
      },

      updatePanelFloatingRect: (id, patch) => {
        const cur = get().panels[id];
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
      version: 3,
      migrate: (persistedState: unknown, version: number) => {
        const st = (persistedState as Record<string, unknown>) || {};
        if (version < 2) {
          st.quatMapping = {
            enabled: false,
            wChannel: 0,
            xChannel: 1,
            yChannel: 2,
            zChannel: 3,
          };
        }
        // Always default Follow & Auto-Y to enabled on fresh boot
        st.plotFollow = true;
        st.plotAutoY = true;
        return st as unknown as AppStoreState;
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

  // Hardware sources (WebSerial / SWD RTT) MUST be connected first!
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

  // Protocol-specific parameter readiness checks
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
