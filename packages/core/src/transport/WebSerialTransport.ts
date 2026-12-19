import type { SerialConfig } from '../types';
import type {
  AuthorizedDeviceSummary,
  DataChunkListener,
  DataTransport,
  DisconnectListener,
} from './types';

interface WebSerialPortLike {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: {
    baudRate: number;
    dataBits?: number;
    stopBits?: number;
    parity?: 'none' | 'even' | 'odd';
    flowControl?: 'none' | 'hardware';
    bufferSize?: number;
  }): Promise<void>;
  close(): Promise<void>;
  getInfo(): { usbVendorId?: number; usbProductId?: number };
}

interface NavigatorSerialLike {
  requestPort(): Promise<WebSerialPortLike>;
  getPorts(): Promise<WebSerialPortLike[]>;
  addEventListener(type: 'disconnect', listener: (ev: Event) => void): void;
  removeEventListener(type: 'disconnect', listener: (ev: Event) => void): void;
}

function getNavigatorSerial(): NavigatorSerialLike {
  const nav = navigator as unknown as { serial?: NavigatorSerialLike };
  if (!nav.serial) {
    throw new Error('Web Serial API is not supported in this browser (use Chrome or Edge over HTTPS/localhost).');
  }
  return nav.serial;
}

export async function listAuthorizedSerialPorts(): Promise<{
  summaries: AuthorizedDeviceSummary[];
  ports: WebSerialPortLike[];
}> {
  const nav = navigator as unknown as { serial?: NavigatorSerialLike };
  if (!nav.serial) return { summaries: [], ports: [] };
  const ports = await nav.serial.getPorts();
  const summaries: AuthorizedDeviceSummary[] = ports.map((p, idx) => {
    const info = p.getInfo();
    const vid = info.usbVendorId;
    const pid = info.usbProductId;
    const hexTag =
      vid !== undefined && pid !== undefined
        ? ` (VID:0x${vid.toString(16).padStart(4, '0')} PID:0x${pid.toString(16).padStart(4, '0')})`
        : '';
    return {
      id: `serial_${idx}`,
      kind: 'webserial',
      label: `Serial Port #${idx + 1}${hexTag}`,
      vendorId: vid,
      productId: pid,
    };
  });
  return { summaries, ports };
}

/**
 * Persistent WebSerial transport.
 * Keeps the port's ReadableStream on the main thread and forwards Uint8Array chunks to listeners,
 * completely eliminating the v1 Detached ReadableStream bug across pause/resume cycles.
 */
export class WebSerialTransport implements DataTransport {
  readonly kind = 'webserial' as const;
  private port: WebSerialPortLike | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reading = false;
  private readLoopPromise: Promise<void> | null = null;
  private connected = false;
  private readonly dataListeners = new Set<DataChunkListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();
  private externalDisconnectHandler: ((ev: Event) => void) | null = null;

  private config: SerialConfig;
  private preselectedPortIndex?: number;

  constructor(config: SerialConfig, preselectedPortIndex?: number) {
    this.config = config;
    this.preselectedPortIndex = preselectedPortIndex;
  }

  get isConnected(): boolean {
    return this.connected && this.port !== null;
  }

  onData(listener: DataChunkListener): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onDisconnect(listener: DisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  async connect(): Promise<void> {
    if (this.connected) {
      await this.disconnect();
    }
    const serial = getNavigatorSerial();

    let targetPort: WebSerialPortLike | undefined;
    if (this.preselectedPortIndex !== undefined) {
      const ports = await serial.getPorts();
      targetPort = ports[this.preselectedPortIndex];
      if (!targetPort) {
        throw new Error(`Authorized serial port index ${this.preselectedPortIndex} not found.`);
      }
    } else {
      targetPort = await serial.requestPort();
    }

    await targetPort.open({
      baudRate: this.config.baudRate,
      dataBits: this.config.dataBits,
      stopBits: this.config.stopBits,
      parity: this.config.parity,
      flowControl: this.config.flowControl,
      bufferSize: this.config.bufferSize || 32768,
    });

    this.port = targetPort;
    this.connected = true;

    if (targetPort.writable) {
      this.writer = targetPort.writable.getWriter();
    }

    this.externalDisconnectHandler = (ev: Event) => {
      if ((ev as unknown as { target?: unknown }).target === this.port) {
        this.handleUnexpectedClose('Serial device unplugged');
      }
    };
    serial.addEventListener('disconnect', this.externalDisconnectHandler);

    this.startReadLoop();
  }

  async disconnect(): Promise<void> {
    this.reading = false;
    const serial = (navigator as unknown as { serial?: NavigatorSerialLike }).serial;
    if (serial && this.externalDisconnectHandler) {
      serial.removeEventListener('disconnect', this.externalDisconnectHandler);
      this.externalDisconnectHandler = null;
    }

    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        // Ignore cancel errors during teardown
      }
      try {
        this.reader.releaseLock();
      } catch {
        // Ignore
      }
      this.reader = null;
    }

    if (this.readLoopPromise) {
      await this.readLoopPromise.catch(() => {});
      this.readLoopPromise = null;
    }

    if (this.writer) {
      try {
        this.writer.releaseLock();
      } catch {
        // Ignore
      }
      this.writer = null;
    }

    const p = this.port;
    this.port = null;
    const wasConnected = this.connected;
    this.connected = false;

    if (p) {
      try {
        await p.close();
      } catch {
        // Ignore if already closed
      }
    }

    if (wasConnected) {
      this.emitDisconnect();
    }
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.isConnected || !this.port || !this.port.writable) {
      throw new Error('Serial port is not connected or not writable.');
    }
    if (!this.writer) {
      this.writer = this.port.writable.getWriter();
    }
    await this.writer.write(data);
  }

  private startReadLoop(): void {
    if (!this.port || !this.port.readable) return;
    this.reading = true;
    this.reader = this.port.readable.getReader();

    this.readLoopPromise = (async () => {
      try {
        while (this.reading && this.reader) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            for (const listener of this.dataListeners) {
              listener(value);
            }
          }
        }
      } catch (err) {
        if (this.reading) {
          const msg = err instanceof Error ? err.message : String(err);
          this.handleUnexpectedClose(msg);
        }
      }
    })();
  }

  private handleUnexpectedClose(reason?: string): void {
    this.reading = false;
    this.connected = false;
    try {
      this.reader?.releaseLock();
    } catch {
      // Ignore
    }
    try {
      this.writer?.releaseLock();
    } catch {
      // Ignore
    }
    this.reader = null;
    this.writer = null;
    this.port = null;
    this.emitDisconnect(reason);
  }

  private emitDisconnect(reason?: string): void {
    for (const listener of this.disconnectListeners) {
      listener(reason);
    }
  }
}
