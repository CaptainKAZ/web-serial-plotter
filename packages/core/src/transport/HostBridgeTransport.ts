import type { DataSourceType } from '../types';
import type { DataChunkListener, DataTransport, DisconnectListener } from './types';

export type HostBridgeSendHandler = (bytes: Uint8Array) => void | Promise<void>;
export type HostBridgeAckHandler = (seq: number) => void;

export interface HostBridgeTransportOptions {
  /** Called when the plotter writes bytes back toward the VS Code extension host. */
  onSend?: HostBridgeSendHandler;
  /** Called when flow-control ack(seq) is signaled. */
  onAck?: HostBridgeAckHandler;
  /** Optional hook invoked during connect(). */
  onConnect?: () => void | Promise<void>;
  /** Optional hook invoked during disconnect(). */
  onDisconnect?: (reason?: string) => void | Promise<void>;
}

export interface HostBridgeStats {
  chunksReceived: number;
  bytesReceived: number;
  bytesSent: number;
  lastAckSeq: number;
  lastTimestampMs: number | null;
}

/**
 * Push-driven DataTransport bridge for VS Code Webview / host IPC environments.
 * Allows the extension host to inject raw byte chunks without blocking on browser serial APIs,
 * report flow-control acks, and receive outbound writes back from the plotter.
 */
export class HostBridgeTransport implements DataTransport {
  readonly kind: DataSourceType = 'host-bridge';

  private connected = false;
  private readonly dataListeners = new Set<DataChunkListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();
  private readonly ackListeners = new Set<HostBridgeAckHandler>();
  private readonly sendListeners = new Set<HostBridgeSendHandler>();

  private readonly connectHook?: () => void | Promise<void>;
  private readonly disconnectHook?: (reason?: string) => void | Promise<void>;

  private chunksReceived = 0;
  private bytesReceived = 0;
  private bytesSent = 0;
  private lastAckSeq = -1;
  private lastTimestampMs: number | null = null;

  constructor(options: HostBridgeTransportOptions = {}) {
    if (options.onSend) {
      this.sendListeners.add(options.onSend);
    }
    if (options.onAck) {
      this.ackListeners.add(options.onAck);
    }
    this.connectHook = options.onConnect;
    this.disconnectHook = options.onDisconnect;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get stats(): HostBridgeStats {
    return {
      chunksReceived: this.chunksReceived,
      bytesReceived: this.bytesReceived,
      bytesSent: this.bytesSent,
      lastAckSeq: this.lastAckSeq,
      lastTimestampMs: this.lastTimestampMs,
    };
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connectHook) {
      await this.connectHook();
    }
    this.connected = true;
  }

  async disconnect(reason?: string): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    if (this.disconnectHook) {
      await this.disconnectHook(reason);
    }
    for (const listener of this.disconnectListeners) {
      listener(reason);
    }
  }

  async write(data: Uint8Array): Promise<void> {
    await this.send(data);
  }

  /**
   * Sends outbound bytes back to the extension host bridge.
   */
  async send(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength === 0) return;
    this.bytesSent += bytes.byteLength;
    for (const listener of this.sendListeners) {
      await listener(bytes);
    }
  }

  /**
   * Injects a raw byte chunk pushed by the extension host into subscribed data listeners.
   */
  pushChunk(chunk: Uint8Array, timestampMs?: number): void {
    if (chunk.byteLength === 0) return;
    this.chunksReceived++;
    this.bytesReceived += chunk.byteLength;
    if (timestampMs !== undefined && Number.isFinite(timestampMs)) {
      this.lastTimestampMs = timestampMs;
    }
    for (const listener of this.dataListeners) {
      listener(chunk, timestampMs);
    }
  }

  /**
   * Signals flow-control acknowledgment of sequence number `seq` back to host listeners.
   */
  ack(seq: number): void {
    this.lastAckSeq = seq;
    for (const listener of this.ackListeners) {
      listener(seq);
    }
  }

  onData(listener: DataChunkListener): () => void {
    this.dataListeners.add(listener);
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onDisconnect(listener: DisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  onAck(listener: HostBridgeAckHandler): () => void {
    this.ackListeners.add(listener);
    return () => {
      this.ackListeners.delete(listener);
    };
  }

  onSend(listener: HostBridgeSendHandler): () => void {
    this.sendListeners.add(listener);
    return () => {
      this.sendListeners.delete(listener);
    };
  }
}
