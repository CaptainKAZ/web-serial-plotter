export type DataSourceType = 'simulated' | 'webserial' | 'rtt' | 'host-bridge';

export type RttProbeType = 'stlink' | 'cmsis-dap';

export type ProtocolType = 'default' | 'justfloat' | 'firewater' | 'aresplot' | 'custom';

export type Locale = 'zh-CN' | 'en-US';

export type ThemeMode = 'dark' | 'light';

export const AresOriginalType = {
  INT8: 0x00,
  UINT8: 0x01,
  INT16: 0x02,
  UINT16: 0x03,
  INT32: 0x04,
  UINT32: 0x05,
  FLOAT32: 0x06,
  FLOAT64: 0x07,
  BOOL: 0x08,
} as const;

export type AresOriginalTypeValue = (typeof AresOriginalType)[keyof typeof AresOriginalType];

export const AresAckStatus = {
  OK: 0x00,
  ERROR_CHECKSUM: 0x01,
  ERROR_UNKNOWN_CMD: 0x02,
  ERROR_INVALID_PAYLOAD: 0x03,
  ERROR_ADDR_INVALID: 0x04,
  ERROR_TYPE_UNSUPPORTED: 0x05,
  ERROR_RATE_UNACHIEVABLE: 0x06,
  ERROR_MCU_BUSY_OR_LIMIT: 0x07,
  ERROR_GENERAL_FAIL: 0xff,
} as const;

export type AresAckStatusValue = (typeof AresAckStatus)[keyof typeof AresAckStatus];

export interface ElfRawSymbol {
  name: string;
  type_name: string;
  address: number;
  size: number;
  file_name?: string | null;
  line_number?: number | null;
}

export interface ElfSymbol extends ElfRawSymbol {
  displayType: string;
  protocolType: AresOriginalTypeValue | null;
  addressHex: string;
  disambiguationLabel?: string;
}

export interface RamRegion {
  name: string;
  address: number;
  size: number;
}

export interface ElfMetadata {
  architecture: string;
  is_little_endian: boolean;
  entry_point: number;
  has_dwarf: boolean;
  rtt_symbol_address: number | null;
  rtt_symbol_size: number | null;
  ram_regions: RamRegion[];
}

export interface StoredElfMeta {
  id: string;
  fileName: string;
  uploadedAt: number; // Unix timestamp (ms)
  sizeBytes: number;
  sha256Short: string;
  symbolCount: number;
  rttSymbolAddress: number | null;
}

export interface MonitoredSlot {
  slotIndex: number;
  symbol: ElfSymbol;
  color: string;
  visible: boolean;
  alias?: string;
}

export interface ChannelConfig {
  index: number;
  name: string;
  color: string;
  visible: boolean;
}

export interface SimulatedConfig {
  numChannels: number;
  frequencyHz: number;
  amplitude: number;
  noiseLevel: number;
}

export interface SerialConfig {
  baudRate: number;
  dataBits: 7 | 8;
  stopBits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  flowControl: 'none' | 'hardware';
  bufferSize: number;
}

export interface RttChannelInfo {
  index: number;
  direction: 'up' | 'down';
  name: string;
  bufferAddr: number;
  sizeOfBuffer: number;
  flags: number;
}

export interface RttControlBlockInfo {
  address: number;
  maxNumUpBuffers: number;
  maxNumDownBuffers: number;
  upChannels: RttChannelInfo[];
  downChannels: RttChannelInfo[];
}

export interface RttConfig {
  probeType: RttProbeType;
  swdClockHz: number;
  scanMode: 'auto-elf' | 'manual';
  ramStartAddress: number;
  ramScanSize: number;
  upChannel: number;
  downChannel: number;
  pollIntervalMs: number;
}

export interface ChannelStatistics {
  channelIndex: number;
  name: string;
  count: number;
  latest: number | null;
  min: number;
  max: number;
  mean: number;
  std: number;
  rms: number;
  peakToPeak: number;
}

export interface ParsedDataFrame {
  timestampMs: number;
  values: number[];
  rawBytes?: Uint8Array;
  isUnidentified?: boolean;
}

export interface QuaternionMapping {
  enabled: boolean;
  wChannel: number;
  xChannel: number;
  yChannel: number;
  zChannel: number;
  /** 旋转输入模式：四元数 (WXYZ) 或欧拉角 (RPY)，默认 'quat' */
  rotationMode?: 'quat' | 'euler';
  /** 欧拉角 Roll 通道索引，-1 表示未设置 / 常量 0 */
  rollChannel?: number;
  /** 欧拉角 Pitch 通道索引，-1 表示未设置 / 常量 0 */
  pitchChannel?: number;
  /** 欧拉角 Yaw 通道索引，-1 表示未设置 / 常量 0（默认 3） */
  yawChannel?: number;
  /** 欧拉角单位：'deg' 或 'rad'，默认 'rad' */
  eulerUnit?: 'deg' | 'rad';
  /** 可选位置 X 通道索引，-1 表示未设置；三轴全为 -1 时保持纯原地 3D 姿态 */
  posXChannel?: number;
  /** 可选位置 Y 通道索引，-1 表示未设置 */
  posYChannel?: number;
  /** 可选位置 Z 通道索引，-1 表示未设置 */
  posZChannel?: number;
  /** 6D 位姿轨迹尾迹点数（64 ~ 100000，默认 3000） */
  trailLength?: number;
  /** 6D 位姿模式下是否显示历史姿态坐标架（默认 true） */
  showTriads?: boolean;
  /** 6D 位姿模式下最多采样的历史姿态坐标架数量（8 ~ 120，默认 24） */
  maxTriads?: number;
  /** 6D 位姿模式下是否自动居中并等比例归一化轨迹（默认 true） */
  autoNormalizePos?: boolean;
}
