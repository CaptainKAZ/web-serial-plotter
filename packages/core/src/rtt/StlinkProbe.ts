import type { AuthorizedDeviceSummary } from '../transport/types';
import {
  readMemoryViaAligned32,
  type SwdMemoryProbe,
  writeMemoryViaAligned32,
} from './SwdMemoryProbe';

export const STM_VENDOR_ID = 0x0483;

const STLINK_GET_CURRENT_MODE = 0xf5;
const STLINK_DEBUG_COMMAND = 0xf2;
const STLINK_DFU_COMMAND = 0xf3;
const STLINK_DFU_EXIT = 0x07;

const STLINK_DEV_DFU_MODE = 0x00;
const STLINK_DEV_DEBUG_MODE = 0x02;

const STLINK_DEBUG_APIV2_ENTER = 0x30;
const STLINK_DEBUG_ENTER_SWD_NO_RESET = 0xa3;
const STLINK_DEBUG_EXIT = 0x21;
const STLINK_DEBUG_READMEM_32BIT = 0x07;
const STLINK_DEBUG_WRITEMEM_32BIT = 0x08;
const STLINK_DEBUG_APIV2_READ_DAP_REG = 0x45;
const STLINK_DEBUG_APIV2_WRITE_DAP_REG = 0x46;
const STLINK_DEBUG_APIV2_GETLASTRWSTATUS2 = 0x3e;
const STLINK_DEBUG_APIV2_SWD_SET_FREQ = 0x43;

const STLINK_OK = 0x80;
const STLINK_FALSE = 0x81;

export async function listAuthorizedStlinkDevices(): Promise<{
  summaries: AuthorizedDeviceSummary[];
  devices: USBDevice[];
}> {
  if (typeof navigator === 'undefined' || !navigator.usb) {
    return { summaries: [], devices: [] };
  }
  const all = await navigator.usb.getDevices();
  const devices = all.filter((d) => d.vendorId === STM_VENDOR_ID);
  const summaries: AuthorizedDeviceSummary[] = devices.map((d, idx) => {
    const rawSerial = (d.serialNumber || '').trim();
    const shortSerial = rawSerial.length > 6 ? rawSerial.slice(-6) : rawSerial;
    const pidHex = `0x${d.productId.toString(16).padStart(4, '0')}`;
    const suffix = shortSerial ? `#${shortSerial}` : pidHex;
    return {
      id: rawSerial ? `stlink_${rawSerial}` : `stlink_${idx}_${pidHex}`,
      kind: 'stlink-usb',
      label: `${d.productName || 'ST-Link'} (${suffix})`,
      vendorId: d.vendorId,
      productId: d.productId,
    };
  });
  return { summaries, devices };
}

/**
 * WebUSB ST-Link V2 / V2-1 / V3 Non-Intrusive SWD Memory Probe.
 * Enters SWD debug mode WITHOUT halting or resetting the target CPU so real-time RTT streaming works seamlessly.
 */
export class StlinkProbe implements SwdMemoryProbe {
  readonly name = 'ST-Link (WebUSB)';
  private device: USBDevice | null = null;
  private interfaceNumber = 0;
  private epIn = 1;
  private epOut = 2;
  private connected = false;
  private closing = false;
  private ioLock: Promise<void> = Promise.resolve();
  private readonly swdClockHz: number;
  private readonly preselectedDevice?: USBDevice;

  constructor(options?: { swdClockHz?: number; device?: USBDevice }) {
    this.swdClockHz = options?.swdClockHz ?? 4_000_000;
    this.preselectedDevice = options?.device;
  }

  get isConnected(): boolean {
    return this.connected && this.device !== null && this.device.opened;
  }

  async connect(): Promise<void> {
    if (this.connected) {
      await this.disconnect();
    }
    this.closing = false;
    if (typeof navigator === 'undefined' || !navigator.usb) {
      throw new Error('WebUSB API is not supported in this browser.');
    }

    const dev =
      this.preselectedDevice ??
      (await navigator.usb.requestDevice({
        filters: [{ vendorId: STM_VENDOR_ID }],
      }));

    let claimedIface: number | null = null;
    try {
      if (!dev.opened) {
        await dev.open();
      }
      if (!dev.configuration) {
        await dev.selectConfiguration(1);
      }

      const config = dev.configuration;
      if (!config || config.interfaces.length === 0) {
        throw new Error('ST-Link USB configuration has no interfaces.');
      }

      // ST-Link debug interface is always vendor-specific class (0xFF), typically interface 0
      const debugIface =
        config.interfaces.find((iface) =>
          iface.alternates.some((alt) => alt.interfaceClass === 0xff)
        ) ?? config.interfaces[0];

      this.interfaceNumber = debugIface.interfaceNumber;
      await dev.claimInterface(this.interfaceNumber);
      claimedIface = this.interfaceNumber;

      const alt =
        debugIface.alternates.find((a) => a.interfaceClass === 0xff) ??
        debugIface.alternates[0];

      const inEndpoint = alt.endpoints.find(
        (e) => e.direction === 'in' && e.type === 'bulk'
      );
      // On ST-Link V2-1/V3: EP1 IN, EP1 OUT (debug) and EP2 IN (trace). Pick the first bulk OUT!
      const outEndpoint = alt.endpoints.find(
        (e) => e.direction === 'out' && e.type === 'bulk'
      );

      if (!inEndpoint || !outEndpoint) {
        throw new Error('Could not locate ST-Link USB bulk IN/OUT endpoints.');
      }

      this.epIn = inEndpoint.endpointNumber;
      this.epOut = outEndpoint.endpointNumber;
      this.device = dev;

      // 1. Check current ST-Link mode and exit DFU if needed
      const modeResp = await this.xferCommand([STLINK_GET_CURRENT_MODE], 2);
      if (modeResp[0] === STLINK_DEV_DFU_MODE) {
        await this.xferCommand([STLINK_DFU_COMMAND, STLINK_DFU_EXIT], 0);
      }

      // 2. Set SWD clock frequency for V2 (best-effort; V3 ignores V2 freq table gracefully)
      const divisor = this.mapSwdFreqDivisor(this.swdClockHz);
      try {
        await this.xferCommand(
          [
            STLINK_DEBUG_COMMAND,
            STLINK_DEBUG_APIV2_SWD_SET_FREQ,
            divisor & 0xff,
            (divisor >>> 8) & 0xff,
          ],
          2
        );
      } catch {
        // V3 firmware uses extended frequency API; default SWD clock is already >= 4MHz
      }

      // 3. Enter SWD mode (APIV2_ENTER = 0x30, NO_RESET = 0xA3) if not already in DEBUG mode
      const modeAfter = await this.xferCommand([STLINK_GET_CURRENT_MODE], 2);
      if (modeAfter[0] !== STLINK_DEV_DEBUG_MODE) {
        const enterResp = await this.xferCommand(
          [STLINK_DEBUG_COMMAND, STLINK_DEBUG_APIV2_ENTER, STLINK_DEBUG_ENTER_SWD_NO_RESET],
          2
        );
        if (enterResp[0] !== STLINK_OK && enterResp[0] !== STLINK_FALSE) {
          throw new Error(`ST-Link failed to enter SWD mode (status=0x${enterResp[0].toString(16)})`);
        }
      }

      // 4. Ensure Debug/System power-up in DP CTRL/STAT (0x50000000) without halting CPU
      try {
        await this.writeDapReg(0xffff, 0x04, 0x5000_0000);
      } catch {
        // Non-fatal if firmware handles DP power automatically
      }

      this.connected = true;
    } catch (err) {
      this.connected = false;
      this.device = null;
      if (claimedIface !== null) {
        await this.withTimeout(dev.releaseInterface(claimedIface).catch(() => {}), 400);
      }
      if (dev.opened) {
        await this.withTimeout(dev.close().catch(() => {}), 500);
      }
      throw err;
    }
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
    // Drain any in-flight SWD transaction before sending DEBUG_EXIT / closing WinUSB interface
    await this.withTimeout(this.ioLock, 600);

    const dev = this.device;
    this.device = null;
    if (!dev) return;

    try {
      if (dev.opened) {
        const cmd = new Uint8Array(16);
        cmd[0] = STLINK_DEBUG_COMMAND;
        cmd[1] = STLINK_DEBUG_EXIT;
        await this.withTimeout(dev.transferOut(this.epOut, cmd).catch(() => {}), 400);
        await this.withTimeout(dev.releaseInterface(this.interfaceNumber).catch(() => {}), 500);
        await this.withTimeout(dev.close().catch(() => {}), 500);
      }
    } catch {
      // Ignore teardown errors
    }
  }

  async readMemory(address: number, length: number): Promise<Uint8Array> {
    return this.serialized(() =>
      readMemoryViaAligned32(
        address,
        length,
        (alignedAddr, wordCount) => this.readAligned32Raw(alignedAddr, wordCount),
        1024
      )
    );
  }

  async writeMemory(address: number, data: Uint8Array): Promise<void> {
    return this.serialized(() =>
      writeMemoryViaAligned32(
        address,
        data,
        async (alignedAddr) => {
          const arr = await this.readAligned32Raw(alignedAddr, 1);
          return arr[0];
        },
        (alignedAddr, words) => this.writeAligned32Raw(alignedAddr, words),
        1024
      )
    );
  }

  async readUint32(address: number): Promise<number> {
    return this.serialized(async () => {
      const words = await this.readAligned32Raw((address & ~3) >>> 0, 1);
      return words[0] >>> 0;
    });
  }

  async writeUint32(address: number, value: number): Promise<void> {
    return this.serialized(async () => {
      await this.writeAligned32Raw((address & ~3) >>> 0, new Uint32Array([value >>> 0]));
    });
  }

  private async readAligned32Raw(alignedAddr: number, wordCount: number): Promise<Uint32Array> {
    const byteLen = wordCount * 4;
    const cmd = new Uint8Array(16);
    const dv = new DataView(cmd.buffer);
    cmd[0] = STLINK_DEBUG_COMMAND;
    cmd[1] = STLINK_DEBUG_READMEM_32BIT;
    dv.setUint32(2, alignedAddr >>> 0, true);
    dv.setUint16(6, byteLen, true);
    cmd[8] = 0; // AP 0 (AHB-AP)

    await this.rawOut(cmd);
    const dataBytes = await this.rawIn(byteLen);
    await this.checkLastRwStatus();

    const out = new Uint32Array(wordCount);
    const outView = new DataView(dataBytes.buffer, dataBytes.byteOffset, byteLen);
    for (let i = 0; i < wordCount; i++) {
      out[i] = outView.getUint32(i * 4, true);
    }
    return out;
  }

  private async writeAligned32Raw(alignedAddr: number, words: Uint32Array): Promise<void> {
    const byteLen = words.byteLength;
    const cmd = new Uint8Array(16);
    const dv = new DataView(cmd.buffer);
    cmd[0] = STLINK_DEBUG_COMMAND;
    cmd[1] = STLINK_DEBUG_WRITEMEM_32BIT;
    dv.setUint32(2, alignedAddr >>> 0, true);
    dv.setUint16(6, byteLen, true);
    cmd[8] = 0; // AP 0

    const payload = new Uint8Array(byteLen);
    const pView = new DataView(payload.buffer);
    for (let i = 0; i < words.length; i++) {
      pView.setUint32(i * 4, words[i], true);
    }

    await this.rawOut(cmd);
    await this.rawOut(payload);
    await this.checkLastRwStatus();
  }

  private async checkLastRwStatus(): Promise<void> {
    const status = await this.xferCommand(
      [STLINK_DEBUG_COMMAND, STLINK_DEBUG_APIV2_GETLASTRWSTATUS2],
      12
    );
    if (status[0] !== STLINK_OK) {
      throw new Error(`ST-Link SWD memory fault (status=0x${status[0].toString(16)})`);
    }
  }

  private async writeDapReg(port: number, reg: number, value: number): Promise<void> {
    const cmd = new Uint8Array(16);
    const dv = new DataView(cmd.buffer);
    cmd[0] = STLINK_DEBUG_COMMAND;
    cmd[1] = STLINK_DEBUG_APIV2_WRITE_DAP_REG;
    dv.setUint16(2, port, true);
    dv.setUint16(4, reg, true);
    dv.setUint32(6, value >>> 0, true);
    await this.rawOut(cmd);
    await this.rawIn(2);
  }

  // Reference helper if needed for DP IDCODE diagnostics
  protected async readDapReg(port: number, reg: number): Promise<number> {
    const cmd = new Uint8Array(16);
    const dv = new DataView(cmd.buffer);
    cmd[0] = STLINK_DEBUG_COMMAND;
    cmd[1] = STLINK_DEBUG_APIV2_READ_DAP_REG;
    dv.setUint16(2, port, true);
    dv.setUint16(4, reg, true);
    await this.rawOut(cmd);
    const res = await this.rawIn(8);
    return new DataView(res.buffer, res.byteOffset, 8).getUint32(4, true);
  }

  private async xferCommand(bytes: number[], rxLen: number): Promise<Uint8Array> {
    const cmd = new Uint8Array(16);
    cmd.set(bytes);
    await this.rawOut(cmd);
    if (rxLen > 0) {
      return this.rawIn(rxLen);
    }
    return new Uint8Array(0);
  }

  private async rawOut(data: Uint8Array): Promise<void> {
    if (this.closing || !this.device) throw new Error('ST-Link USB device is not open.');
    const res = await this.device.transferOut(
      this.epOut,
      data as unknown as BufferSource
    );
    if (res.status !== 'ok') {
      throw new Error(`ST-Link USB transferOut failed: ${res.status}`);
    }
  }

  private async rawIn(length: number): Promise<Uint8Array> {
    if (this.closing || !this.device) throw new Error('ST-Link USB device is not open.');
    const res = await this.device.transferIn(this.epIn, length);
    if (res.status !== 'ok' || !res.data) {
      throw new Error(`ST-Link USB transferIn failed: ${res.status}`);
    }
    return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }

  private mapSwdFreqDivisor(hz: number): number {
    if (hz >= 4_000_000) return 0; // 4.0 MHz
    if (hz >= 1_800_000) return 1; // 1.8 MHz
    if (hz >= 1_200_000) return 2; // 1.2 MHz
    if (hz >= 950_000) return 3;   // 950 kHz
    return 7;                      // 480 kHz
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
