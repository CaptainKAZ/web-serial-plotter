import type { RamRegion, RttConfig, RttControlBlockInfo } from '../types';
import { CmsisDapProbe, type WebHidDeviceLike } from '../rtt/CmsisDapProbe';
import { RttEngine } from '../rtt/RttEngine';
import { StlinkProbe } from '../rtt/StlinkProbe';
import type { SwdMemoryProbe } from '../rtt/SwdMemoryProbe';
import type { DataChunkListener, DataTransport, DisconnectListener } from './types';

export interface RttTransportInit {
  config: RttConfig;
  elfRttSymbolAddress?: number | null;
  elfRamRegions?: RamRegion[];
  customProbe?: SwdMemoryProbe;
  preselectedUsbDevice?: USBDevice;
  preselectedHidDevice?: WebHidDeviceLike;
  onControlBlockLocated?: (cb: RttControlBlockInfo) => void;
  onScanProgress?: (scanned: number, total: number, currentAddr: number) => void;
}

/**
 * Full-duplex SEGGER RTT DataTransport over ST-Link (WebUSB) or CMSIS-DAP (WebUSB/WebHID).
 * Uses adaptive polling backoff (1 ms burst -> up to 12 ms idle) to maximize throughput while saving USB/SWD bandwidth.
 */
export class RttTransport implements DataTransport {
  readonly kind = 'rtt' as const;
  private probe: SwdMemoryProbe | null = null;
  private engine: RttEngine | null = null;
  private connected = false;
  private polling = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly dataListeners = new Set<DataChunkListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();
  private upChannel: number;
  private downChannel: number;
  private basePollMs: number;
  private readonly init: RttTransportInit;

  constructor(init: RttTransportInit) {
    this.init = init;
    this.upChannel = init.config.upChannel;
    this.downChannel = init.config.downChannel;
    this.basePollMs = Math.max(1, init.config.pollIntervalMs || 2);
  }

  get isConnected(): boolean {
    return this.connected && this.probe !== null && this.probe.isConnected;
  }

  get controlBlock(): RttControlBlockInfo | null {
    return this.engine?.info ?? null;
  }

  setChannels(upChannel: number, downChannel: number): void {
    this.upChannel = upChannel;
    this.downChannel = downChannel;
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

    const probe =
      this.init.customProbe ??
      (this.init.config.probeType === 'stlink'
        ? new StlinkProbe({
            swdClockHz: this.init.config.swdClockHz,
            device: this.init.preselectedUsbDevice,
          })
        : new CmsisDapProbe({
            swdClockHz: this.init.config.swdClockHz,
            usbDevice: this.init.preselectedUsbDevice,
            hidDevice: this.init.preselectedHidDevice,
          }));

    await probe.connect();
    const engine = new RttEngine(probe);

    try {
      const useElfHints = this.init.config.scanMode === 'auto-elf';
      const cb = await engine.locateControlBlock({
        elfRttSymbolAddress: useElfHints ? this.init.elfRttSymbolAddress : null,
        elfRamRegions: useElfHints ? this.init.elfRamRegions : undefined,
        manualStartAddress: this.init.config.ramStartAddress,
        manualScanSize: this.init.config.ramScanSize,
        onProgress: this.init.onScanProgress,
      });
      this.init.onControlBlockLocated?.(cb);
    } catch (err) {
      await probe.disconnect().catch(() => {});
      throw err;
    }

    this.probe = probe;
    this.engine = engine;
    this.connected = true;
    this.startPolling();
  }

  async disconnect(): Promise<void> {
    this.polling = false;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const probe = this.probe;
    this.probe = null;
    this.engine = null;
    const wasConnected = this.connected;
    this.connected = false;

    if (probe) {
      await probe.disconnect().catch(() => {});
    }
    if (wasConnected) {
      for (const l of this.disconnectListeners) l();
    }
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.isConnected || !this.engine) {
      throw new Error('RTT transport is not connected.');
    }
    // Retry briefly if MCU hasn't drained Down-Buffer yet
    const deadline = Date.now() + 500;
    let offset = 0;
    while (offset < data.byteLength) {
      const cb = this.engine.info!;
      const downDesc = cb.downChannels[this.downChannel];
      const maxChunk = downDesc ? Math.max(1, downDesc.sizeOfBuffer - 1) : data.byteLength;
      const slice = data.subarray(offset, Math.min(data.byteLength, offset + maxChunk));
      try {
        await this.engine.writeDownChannel(slice, this.downChannel);
        offset += slice.byteLength;
      } catch (err) {
        if (Date.now() >= deadline) throw err;
        await new Promise((r) => setTimeout(r, 5));
      }
    }
  }

  private startPolling(): void {
    this.polling = true;
    let idleStreak = 0;
    let consecutiveErrors = 0;

    const tick = async () => {
      if (!this.polling || !this.engine) return;
      try {
        const bytes = await this.engine.pollUpChannel(this.upChannel);
        consecutiveErrors = 0;
        if (bytes.byteLength > 0) {
          idleStreak = 0;
          for (const listener of this.dataListeners) {
            listener(bytes);
          }
        } else {
          idleStreak = Math.min(10, idleStreak + 1);
        }
      } catch (err) {
        consecutiveErrors++;
        if (consecutiveErrors >= 6) {
          const msg = err instanceof Error ? err.message : String(err);
          await this.disconnect();
          for (const l of this.disconnectListeners) l(`RTT SWD communication lost: ${msg}`);
          return;
        }
      }

      if (this.polling) {
        const delayMs = idleStreak === 0 ? this.basePollMs : Math.min(12, this.basePollMs + idleStreak);
        this.pollTimer = setTimeout(tick, delayMs);
      }
    };

    this.pollTimer = setTimeout(tick, this.basePollMs);
  }
}
