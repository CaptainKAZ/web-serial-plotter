import { ADI, type DAPProtocol, type Transport, WebUSB } from 'dapjs';
import type { AuthorizedDeviceSummary } from '../transport/types';
import {
  readMemoryViaAligned32,
  type SwdMemoryProbe,
  writeMemoryViaAligned32,
} from './SwdMemoryProbe';

// Minimal WebHID browser types so strict TS builds without extra global packages
interface WebHidReportEvent {
  data: DataView;
  reportId: number;
}

interface WebHidCollectionInfo {
  usagePage?: number;
  usage?: number;
}

export interface WebHidDeviceLike {
  readonly opened: boolean;
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  readonly collections?: WebHidCollectionInfo[];
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
  addEventListener(type: 'inputreport', listener: (ev: WebHidReportEvent) => void): void;
  removeEventListener(type: 'inputreport', listener: (ev: WebHidReportEvent) => void): void;
}

interface NavigatorHidLike {
  getDevices(): Promise<WebHidDeviceLike[]>;
  requestDevice(options: {
    filters: Array<{ vendorId?: number; usagePage?: number }>;
  }): Promise<WebHidDeviceLike[]>;
}

/**
 * Browser WebHID Transport implementation conforming to dapjs `Transport` interface.
 * Enables full support for CMSIS-DAP v1 (HID-mode DAPLink probes) right in Chrome/Edge!
 */
export class WebHidDapTransport implements Transport {
  readonly packetSize = 64;
  private readonly device: WebHidDeviceLike;
  private readonly rxQueue: DataView[] = [];
  private readonly waiters: Array<{
    resolve: (dv: DataView) => void;
    reject: (err: Error) => void;
  }> = [];
  private reportListener: ((ev: WebHidReportEvent) => void) | null = null;

  constructor(device: WebHidDeviceLike) {
    this.device = device;
  }

  async open(): Promise<void> {
    if (!this.device.opened) {
      await this.device.open();
    }
    this.reportListener = (ev: WebHidReportEvent) => {
      const copy = new Uint8Array(ev.data.byteLength);
      copy.set(new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength));
      const dv = new DataView(copy.buffer);
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter.resolve(dv);
      } else {
        this.rxQueue.push(dv);
      }
    };
    this.device.addEventListener('inputreport', this.reportListener);
  }

  async close(): Promise<void> {
    if (this.reportListener) {
      this.device.removeEventListener('inputreport', this.reportListener);
      this.reportListener = null;
    }
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(new Error('CMSIS-DAP WebHID closed.'));
    }
    this.rxQueue.length = 0;
    if (this.device.opened) {
      await this.device.close();
    }
  }

  async read(): Promise<DataView> {
    const queued = this.rxQueue.shift();
    if (queued) return queued;
    return new Promise<DataView>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error('CMSIS-DAP WebHID response timeout.'));
      }, 2500);
      const wrappedResolve = (dv: DataView) => {
        clearTimeout(timer);
        resolve(dv);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  async write(data: BufferSource): Promise<void> {
    const src =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const packet = new Uint8Array(this.packetSize);
    packet.set(src.subarray(0, this.packetSize));
    await this.device.sendReport(0, packet);
  }
}

export async function listAuthorizedDapDevices(): Promise<{
  summaries: AuthorizedDeviceSummary[];
  usbDevices: USBDevice[];
  hidDevices: WebHidDeviceLike[];
}> {
  const summaries: AuthorizedDeviceSummary[] = [];
  let usbDevices: USBDevice[] = [];
  let hidDevices: WebHidDeviceLike[] = [];

  if (typeof navigator !== 'undefined' && navigator.usb) {
    const allUsb = await navigator.usb.getDevices();
    // Exclude ST-Link (0x0483) unless its product name explicitly mentions CMSIS-DAP
    usbDevices = allUsb.filter(
      (d) =>
        (d.productName || '').toUpperCase().includes('CMSIS-DAP') ||
        (d.productName || '').toUpperCase().includes('DAPLINK') ||
        d.vendorId === 0x0d28 // ARM mbed / DAPLink official VID
    );
    usbDevices.forEach((d, idx) => {
      summaries.push({
        id: `dap_usb_${idx}`,
        kind: 'dap-usb',
        label: `${d.productName || 'CMSIS-DAP v2'} (WebUSB)`,
        vendorId: d.vendorId,
        productId: d.productId,
      });
    });
  }

  const navHid = (navigator as unknown as { hid?: NavigatorHidLike }).hid;
  if (navHid) {
    const allHid = await navHid.getDevices();
    hidDevices = allHid.filter(
      (d) =>
        (d.productName || '').toUpperCase().includes('CMSIS-DAP') ||
        (d.productName || '').toUpperCase().includes('DAPLINK') ||
        d.vendorId === 0x0d28 ||
        (d.collections || []).some((c) => c.usagePage === 0xff00)
    );
    hidDevices.forEach((d, idx) => {
      summaries.push({
        id: `dap_hid_${idx}`,
        kind: 'dap-hid',
        label: `${d.productName || 'CMSIS-DAP v1'} (WebHID)`,
        vendorId: d.vendorId,
        productId: d.productId,
      });
    });
  }

  return { summaries, usbDevices, hidDevices };
}

/**
 * Dual-mode CMSIS-DAP (v2 WebUSB + v1 WebHID) non-intrusive SWD memory probe.
 */
export class CmsisDapProbe implements SwdMemoryProbe {
  name = 'CMSIS-DAP';
  private adi: ADI | null = null;
  private transport: Transport | null = null;
  private connected = false;
  private closing = false;
  private ioLock: Promise<void> = Promise.resolve();
  private readonly swdClockHz: number;
  private readonly preferredMode: 'auto' | 'webusb' | 'webhid';
  private readonly preselectedUsb?: USBDevice;
  private readonly preselectedHid?: WebHidDeviceLike;

  constructor(options?: {
    swdClockHz?: number;
    preferredMode?: 'auto' | 'webusb' | 'webhid';
    usbDevice?: USBDevice;
    hidDevice?: WebHidDeviceLike;
  }) {
    this.swdClockHz = options?.swdClockHz ?? 4_000_000;
    this.preferredMode = options?.preferredMode ?? 'auto';
    this.preselectedUsb = options?.usbDevice;
    this.preselectedHid = options?.hidDevice;
  }

  get isConnected(): boolean {
    return this.connected && this.adi !== null;
  }

  async connect(): Promise<void> {
    if (this.connected) {
      await this.disconnect();
    }
    this.closing = false;

    const transport = await this.acquireTransport();
    const adi = new ADI(transport, 1 as DAPProtocol, this.swdClockHz);
    try {
      await adi.connect();
    } catch (err) {
      await this.withTimeout(adi.disconnect().catch(() => {}), 400);
      await this.withTimeout(transport.close().catch(() => {}), 500);
      throw err;
    }

    this.transport = transport;
    this.adi = adi;
    this.connected = true;
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    this.connected = false;
    await this.withTimeout(this.ioLock, 600);
    const adi = this.adi;
    const tr = this.transport;
    this.adi = null;
    this.transport = null;

    if (adi) {
      await this.withTimeout(adi.disconnect().catch(() => {}), 500);
    }
    if (tr) {
      await this.withTimeout(tr.close().catch(() => {}), 500);
    }
  }

  async readMemory(address: number, length: number): Promise<Uint8Array> {
    return this.serialized(() =>
      readMemoryViaAligned32(
        address,
        length,
        async (alignedAddr, wordCount) => {
          if (this.closing || !this.adi) throw new Error('CMSIS-DAP not connected.');
          return this.adi.readBlock(alignedAddr >>> 0, wordCount);
        },
        512
      )
    );
  }

  async writeMemory(address: number, data: Uint8Array): Promise<void> {
    return this.serialized(() =>
      writeMemoryViaAligned32(
        address,
        data,
        async (alignedAddr) => {
          if (this.closing || !this.adi) throw new Error('CMSIS-DAP not connected.');
          return (await this.adi.readMem32(alignedAddr >>> 0)) >>> 0;
        },
        async (alignedAddr, words) => {
          if (this.closing || !this.adi) throw new Error('CMSIS-DAP not connected.');
          await this.adi.writeBlock(alignedAddr >>> 0, words);
        },
        512
      )
    );
  }

  async readUint32(address: number): Promise<number> {
    return this.serialized(async () => {
      if (this.closing || !this.adi) throw new Error('CMSIS-DAP not connected.');
      return ((await this.adi.readMem32((address & ~3) >>> 0)) >>> 0);
    });
  }

  async writeUint32(address: number, value: number): Promise<void> {
    return this.serialized(async () => {
      if (this.closing || !this.adi) throw new Error('CMSIS-DAP not connected.');
      await this.adi.writeMem32((address & ~3) >>> 0, value >>> 0);
    });
  }

  private async acquireTransport(): Promise<Transport> {
    if (this.preselectedUsb) {
      this.name = 'CMSIS-DAP v2 (WebUSB)';
      return new WebUSB(this.preselectedUsb);
    }
    if (this.preselectedHid) {
      this.name = 'CMSIS-DAP v1 (WebHID)';
      return new WebHidDapTransport(this.preselectedHid);
    }

    const navHid = (navigator as unknown as { hid?: NavigatorHidLike }).hid;

    if (this.preferredMode === 'webhid') {
      if (!navHid) throw new Error('WebHID API is not supported in this browser.');
      const devices = await navHid.requestDevice({
        filters: [{ usagePage: 0xff00 }, { vendorId: 0x0d28 }],
      });
      if (!devices || devices.length === 0) {
        throw new Error('No CMSIS-DAP HID device selected.');
      }
      this.name = 'CMSIS-DAP v1 (WebHID)';
      return new WebHidDapTransport(devices[0]);
    }

    if (this.preferredMode === 'webusb') {
      if (!navigator.usb) throw new Error('WebUSB API is not supported in this browser.');
      const dev = await navigator.usb.requestDevice({
        filters: [{ vendorId: 0x0d28 }, { classCode: 0xff }],
      });
      this.name = 'CMSIS-DAP v2 (WebUSB)';
      return new WebUSB(dev);
    }

    // Auto mode: Try WebUSB first if available; if user cancels or device is HID-only, fallback to WebHID
    if (typeof navigator !== 'undefined' && navigator.usb) {
      try {
        const dev = await navigator.usb.requestDevice({
          filters: [{ vendorId: 0x0d28 }, { classCode: 0xff }],
        });
        this.name = 'CMSIS-DAP v2 (WebUSB)';
        return new WebUSB(dev);
      } catch (usbErr) {
        if (!navHid) throw usbErr;
      }
    }

    if (navHid) {
      const devices = await navHid.requestDevice({
        filters: [{ usagePage: 0xff00 }, { vendorId: 0x0d28 }],
      });
      if (devices && devices.length > 0) {
        this.name = 'CMSIS-DAP v1 (WebHID)';
        return new WebHidDapTransport(devices[0]);
      }
    }

    throw new Error('No CMSIS-DAP probe selected.');
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.ioLock.then(task, task);
    this.ioLock = next.then(
      () => {},
      () => {}
    );
    return next;
  }
}
