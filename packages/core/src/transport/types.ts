import type { DataSourceType } from '../types';

export type DataChunkListener = (chunk: Uint8Array, timestampMs?: number) => void;
export type DisconnectListener = (reason?: string) => void;

export interface AuthorizedDeviceSummary {
  id: string;
  kind: 'webserial' | 'stlink-usb' | 'dap-usb' | 'dap-hid';
  label: string;
  vendorId?: number;
  productId?: number;
}

export interface DataTransport {
  readonly kind: DataSourceType;
  readonly isConnected: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  onData(listener: DataChunkListener): () => void;
  onDisconnect(listener: DisconnectListener): () => void;
}

/** Alias matching Plotter V3 naming conventions. */
export type IDataTransport = DataTransport;
