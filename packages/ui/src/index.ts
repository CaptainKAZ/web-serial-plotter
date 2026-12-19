export { PlotterWorkbench, type PlotterWorkbenchProps } from './PlotterWorkbench';
export { appController } from './controller';
export {
  SinglePanelProvider,
  useSinglePanel,
  type SinglePanelContextValue,
  type SinglePanelProviderProps,
} from './context/SinglePanelContext';
export {
  aresLogoDark,
  aresLogoLight,
} from './assets/logos';
export {
  useAppStore,
  useT,
  setCustomStateStorage,
  createDefaultPanels,
  createDefaultXyConfig,
  createDefaultXyzConfig,
  createDefaultFftConfig,
  evaluateCaptureReadiness,
  SERIES_PALETTE,
  ALL_PANEL_IDS,
  DEFAULT_DOCK_ORDER,
  type PanelId,
  type PanelWindowConfig,
  type FloatingRect,
  type VirtualChannelConfig,
  type XyPairConfig,
  type XyConfig,
  type XyzConfig,
  type FftConfig,
  type AppStoreState,
} from './store/useAppStore';
export { initDualModeWebMcp, getRegisteredWebMcpTools } from './mcp';
export type {
  CustomStateStorage,
  HostBridgeStreamPacket,
  HostBridgeTransportAdapter,
  PlotterHostBridge,
  PlotterWorkbenchApi,
  DecodedBatchPayload,
  RingBufferSnapshot,
  RemoteWorkbenchAction,
  RemoteActionRequest,
  FftReport,
  FftChannelReport,
  FftPeak,
  FftWindowType,
  FftTimeSource,
  FftTimestampUnit,
  FftScaleMode,
} from './types/hostBridge';
export {
  compileVirtualExpression,
  validateVirtualExpression,
  computeFftReport,
} from './adapters/mathCompat';
