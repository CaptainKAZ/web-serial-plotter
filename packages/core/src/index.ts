// Core types
export * from './types';

// Buffers
export { ByteRingBuffer } from './buffer/ByteRingBuffer';
export {
  ColumnarRingBuffer,
  type DownsampledSeries,
  type VirtualColumnEvaluator,
  type VirtualLayoutChangedCallback,
} from './buffer/ColumnarRingBuffer';

// Math engines (zero eval / zero DOM / CSP-safe)
export {
  VirtualChannelBatchCompiler,
  type VirtualChannelDef,
  type VirtualChannelStatus,
  type CompiledVirtualChannel,
  type VirtualChannelBatchCompileContext,
  type VirtualChannelBatchCompileResult,
} from './math/virtualChannels';
export {
  computeFft,
  type TimestampUnit,
  type FftWindowType,
  type FftScale,
  type FftTimeSource,
  type FftPeak,
  type FftComputeOptions,
  type FftSeriesResult,
  type FftComputeResult,
} from './math/fftEngine';

// Protocols
export {
  StreamProtocolParser,
  compileCustomParser,
  type CustomParserResult,
  type CustomParserFn,
} from './protocol/parsers';
export {
  ARESPLOT_SOP,
  ARESPLOT_EOP,
  ARESPLOT_CMD,
  calculateAresplotChecksum,
  buildStartMonitorFrame,
  buildSetVariableFrame,
  buildSetSampleRateFrame,
  formatAckStatus,
  AresplotFrameParser,
  AresplotTimestampSynchronizer,
  type AresplotMonitorSymbolSpec,
  type AresplotParsedEvent,
} from './protocol/aresplot';

// Transports
export type {
  DataChunkListener,
  DisconnectListener,
  AuthorizedDeviceSummary,
  DataTransport,
  IDataTransport,
} from './transport/types';
export {
  HostBridgeTransport,
  type HostBridgeSendHandler,
  type HostBridgeAckHandler,
  type HostBridgeTransportOptions,
  type HostBridgeStats,
} from './transport/HostBridgeTransport';
export {
  WebSerialTransport,
  listAuthorizedSerialPorts,
} from './transport/WebSerialTransport';
export {
  RttTransport,
  type RttTransportInit,
} from './transport/RttTransport';

// RTT & Probes
export {
  readMemoryViaAligned32,
  writeMemoryViaAligned32,
  type SwdMemoryProbe,
} from './rtt/SwdMemoryProbe';
export {
  RttEngine,
  type RttScanOptions,
} from './rtt/RttEngine';
export {
  STM_VENDOR_ID,
  StlinkProbe,
  listAuthorizedStlinkDevices,
} from './rtt/StlinkProbe';
export {
  WebHidDapTransport,
  CmsisDapProbe,
  listAuthorizedDapDevices,
  type WebHidDeviceLike,
} from './rtt/CmsisDapProbe';

// ELF & persistence
export {
  augmentElfSymbol,
  attachDisambiguationLabels,
  filterElfSymbols,
  parseElfBinary,
  type ParsedElfBundle,
  type SymbolSearchOptions,
} from './elf/elfService';
export {
  computeShortHash,
  listStoredElfMeta,
  getActiveStoredElfId,
  setActiveStoredElfId,
  saveUploadedElf,
  loadStoredElfBytes,
  removeStoredElf,
  formatElfTimestamp,
} from './storage/elfPersistence';

// Worker message contracts (type-only export so importing @plotter/core has zero worker side effects)
export type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
  WorkerAckPayload,
} from './worker/data.worker';
