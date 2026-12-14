import { describe, expect, it } from 'vitest';
import {
  readMemoryViaAligned32,
  type SwdMemoryProbe,
  writeMemoryViaAligned32,
} from '../../src/core/rtt/SwdMemoryProbe';
import { RttEngine } from '../../src/core/rtt/RttEngine';
import { RttTransport } from '../../src/core/transport/RttTransport';
import {
  AresplotFrameParser,
  buildStartMonitorFrame,
} from '../../src/core/protocol/aresplot';
import { AresOriginalType } from '../../src/core/types';

/**
 * Simulated 128 KB ARM Cortex-M SRAM at 0x2000_0000 with strict 1 KB (0x400) TAR page boundary checks!
 * If any caller attempts a single block access crossing a 0x400 boundary or unaligned 32-bit word, it throws!
 */
class MockMcuSramProbe implements SwdMemoryProbe {
  readonly name = 'MockMcuSramProbe';
  readonly baseAddr = 0x2000_0000;
  readonly ram = new Uint8Array(128 * 1024);
  private open = false;

  get isConnected(): boolean {
    return this.open;
  }

  async connect(): Promise<void> {
    this.open = true;
  }

  async disconnect(): Promise<void> {
    this.open = false;
  }

  async readMemory(address: number, length: number): Promise<Uint8Array> {
    return readMemoryViaAligned32(
      address,
      length,
      async (alignedAddr, wordCount) => {
        this.assertAlignedAndSingleTarPage(alignedAddr, wordCount * 4);
        const rel = alignedAddr - this.baseAddr;
        const out = new Uint32Array(wordCount);
        const dv = new DataView(this.ram.buffer, rel, wordCount * 4);
        for (let i = 0; i < wordCount; i++) {
          out[i] = dv.getUint32(i * 4, true);
        }
        return out;
      },
      1024
    );
  }

  async writeMemory(address: number, data: Uint8Array): Promise<void> {
    return writeMemoryViaAligned32(
      address,
      data,
      (alignedAddr) => this.readUint32(alignedAddr),
      async (alignedAddr, words) => {
        this.assertAlignedAndSingleTarPage(alignedAddr, words.byteLength);
        const rel = alignedAddr - this.baseAddr;
        const dv = new DataView(this.ram.buffer, rel, words.byteLength);
        for (let i = 0; i < words.length; i++) {
          dv.setUint32(i * 4, words[i], true);
        }
      },
      1024
    );
  }

  async readUint32(address: number): Promise<number> {
    this.assertAlignedAndSingleTarPage(address, 4);
    const rel = address - this.baseAddr;
    return new DataView(this.ram.buffer, rel, 4).getUint32(0, true);
  }

  async writeUint32(address: number, value: number): Promise<void> {
    this.assertAlignedAndSingleTarPage(address, 4);
    const rel = address - this.baseAddr;
    new DataView(this.ram.buffer, rel, 4).setUint32(0, value >>> 0, true);
  }

  private assertAlignedAndSingleTarPage(addr: number, byteLen: number): void {
    if ((addr & 3) !== 0) {
      throw new Error(`Unaligned SWD 32-bit access at 0x${addr.toString(16)}`);
    }
    if (byteLen > 0) {
      const firstPage = addr >>> 10;
      const lastPage = (addr + byteLen - 1) >>> 10;
      if (firstPage !== lastPage) {
        throw new Error(
          `AHB-AP TAR 1KB boundary crossed: 0x${addr.toString(16)} + ${byteLen} bytes!`
        );
      }
    }
    const rel = addr - this.baseAddr;
    if (rel < 0 || rel + byteLen > this.ram.byteLength) {
      throw new Error(`Memory access out of SRAM bounds: 0x${addr.toString(16)}`);
    }
  }

  /**
   * Lays out a genuine SEGGER_RTT_CB in simulated MCU SRAM, including channel names and ring buffers.
   */
  installRttControlBlock(params: {
    cbOffset: number;
    upBufOffset: number;
    upBufSize: number;
    downBufOffset: number;
    downBufSize: number;
  }): void {
    const enc = new TextEncoder();
    const dv = new DataView(this.ram.buffer);

    // Channel name strings
    const nameOffset = params.cbOffset + 200;
    this.ram.set(enc.encode('AresPlot\0'), nameOffset);

    // 1. acID[16] = "SEGGER RTT\0\0\0\0\0\0"
    this.ram.fill(0, params.cbOffset, params.cbOffset + 72);
    this.ram.set(enc.encode('SEGGER RTT'), params.cbOffset);

    // 2. MaxNumUpBuffers = 1, MaxNumDownBuffers = 1
    dv.setInt32(params.cbOffset + 16, 1, true);
    dv.setInt32(params.cbOffset + 20, 1, true);

    // 3. aUp[0] descriptor at +24
    const upBase = params.cbOffset + 24;
    dv.setUint32(upBase + 0, this.baseAddr + nameOffset, true);
    dv.setUint32(upBase + 4, this.baseAddr + params.upBufOffset, true);
    dv.setUint32(upBase + 8, params.upBufSize, true);
    dv.setUint32(upBase + 12, 0, true); // WrOff
    dv.setUint32(upBase + 16, 0, true); // RdOff
    dv.setUint32(upBase + 20, 0, true); // Flags

    // 4. aDown[0] descriptor at +48
    const downBase = params.cbOffset + 48;
    dv.setUint32(downBase + 0, this.baseAddr + nameOffset, true);
    dv.setUint32(downBase + 4, this.baseAddr + params.downBufOffset, true);
    dv.setUint32(downBase + 8, params.downBufSize, true);
    dv.setUint32(downBase + 12, 0, true); // WrOff
    dv.setUint32(downBase + 16, 0, true); // RdOff
    dv.setUint32(downBase + 20, 0, true); // Flags
  }

  /** Simulates MCU firmware writing bytes into aUp[0] ring buffer. */
  mcuWriteUp(cbOffset: number, payload: Uint8Array): void {
    const dv = new DataView(this.ram.buffer);
    const upBase = cbOffset + 24;
    const pBufRel = dv.getUint32(upBase + 4, true) - this.baseAddr;
    const size = dv.getUint32(upBase + 8, true);
    let wrOff = dv.getUint32(upBase + 12, true);

    for (let i = 0; i < payload.length; i++) {
      this.ram[pBufRel + wrOff] = payload[i];
      wrOff = (wrOff + 1) % size;
    }
    dv.setUint32(upBase + 12, wrOff, true);
  }

  /** Simulates MCU firmware draining bytes from aDown[0] ring buffer. */
  mcuReadDown(cbOffset: number): Uint8Array {
    const dv = new DataView(this.ram.buffer);
    const downBase = cbOffset + 48;
    const pBufRel = dv.getUint32(downBase + 4, true) - this.baseAddr;
    const size = dv.getUint32(downBase + 8, true);
    const wrOff = dv.getUint32(downBase + 12, true);
    let rdOff = dv.getUint32(downBase + 16, true);

    const out: number[] = [];
    while (rdOff !== wrOff) {
      out.push(this.ram[pBufRel + rdOff]);
      rdOff = (rdOff + 1) % size;
    }
    dv.setUint32(downBase + 16, rdOff, true);
    return new Uint8Array(out);
  }
}

describe('SWD Aligned Memory Helper & SEGGER RTT Engine', () => {
  it('handles unaligned read/write across 1 KB (0x400) AHB-AP TAR boundaries cleanly', async () => {
    const probe = new MockMcuSramProbe();
    await probe.connect();

    // Crosses 0x2000_0400 boundary at unaligned start 0x2000_03FD!
    const testData = new Uint8Array(137);
    for (let i = 0; i < testData.length; i++) testData[i] = (i * 7 + 3) & 0xff;

    await probe.writeMemory(0x2000_03fd, testData);
    const readBack = await probe.readMemory(0x2000_03fd, testData.length);
    expect(Array.from(readBack)).toEqual(Array.from(testData));
  });

  it('rejects false "SEGGER RTT" strings and locates real control block straddling a 4 KB scan boundary', async () => {
    const probe = new MockMcuSramProbe();
    await probe.connect();
    const enc = new TextEncoder();

    // Plant a FAKE "SEGGER RTT\0\0\0\0\0\0" string with garbage descriptor values at 0x2000_0100
    probe.ram.set(enc.encode('SEGGER RTT'), 0x100);
    new DataView(probe.ram.buffer).setInt32(0x100 + 16, 999, true); // Bogus MaxNumUpBuffers

    // Plant the REAL control block right across the 4096-byte (0x1000) chunk boundary at offset 0x0FF8!
    const cbOffset = 0x0ff8;
    probe.installRttControlBlock({
      cbOffset,
      upBufOffset: 0x2000,
      upBufSize: 32, // Tiny 32-byte ring to force wrap-around!
      downBufOffset: 0x2100,
      downBufSize: 32,
    });

    const engine = new RttEngine(probe);
    const cb = await engine.locateControlBlock({
      manualStartAddress: 0x2000_0000,
      manualScanSize: 16 * 1024,
    });

    expect(cb.address).toBe(0x2000_0ff8);
    expect(cb.upChannels[0].name).toBe('AresPlot');

    // Test Up-Buffer ring wrap-around (write 20 bytes + read, then write 22 bytes wrapping past 32!)
    const msg1 = enc.encode('0123456789ABCDEFGHIJ');
    probe.mcuWriteUp(cbOffset, msg1);
    expect(Array.from(await engine.pollUpChannel(0))).toEqual(Array.from(msg1));

    const msg2 = enc.encode('WRAP_AROUND_PAYLOAD_OK');
    probe.mcuWriteUp(cbOffset, msg2);
    expect(Array.from(await engine.pollUpChannel(0))).toEqual(Array.from(msg2));

    // Test Down-Buffer ring wrap-around with AresPlot START_MONITOR binary frames
    const frame = buildStartMonitorFrame([
      { address: 0x2000_3000, originalType: AresOriginalType.FLOAT32 },
      { address: 0x2000_3004, originalType: AresOriginalType.INT32 },
    ]); // 17 bytes
    await engine.writeDownChannel(frame, 0);
    expect(Array.from(probe.mcuReadDown(cbOffset))).toEqual(Array.from(frame));

    // Write a second 17-byte frame to force wrap-around across the 32-byte Down-Buffer!
    await engine.writeDownChannel(frame, 0);
    expect(Array.from(probe.mcuReadDown(cbOffset))).toEqual(Array.from(frame));
  });

  it('streams AresPlot frames end-to-end through RttTransport', async () => {
    const probe = new MockMcuSramProbe();
    const cbOffset = 0x400;
    probe.installRttControlBlock({
      cbOffset,
      upBufOffset: 0x1000,
      upBufSize: 256,
      downBufOffset: 0x1200,
      downBufSize: 256,
    });

    const transport = new RttTransport({
      config: {
        probeType: 'stlink',
        swdClockHz: 4_000_000,
        scanMode: 'auto-elf',
        ramStartAddress: 0x2000_0000,
        ramScanSize: 8192,
        upChannel: 0,
        downChannel: 0,
        pollIntervalMs: 1,
      },
      elfRttSymbolAddress: 0x2000_0400, // Instant O(1) ELF symbol lock-on
      customProbe: probe,
    });

    const receivedChunks: Uint8Array[] = [];
    transport.onData((chunk) => receivedChunks.push(chunk));

    await transport.connect();
    expect(transport.isConnected).toBe(true);
    expect(transport.controlBlock?.address).toBe(0x2000_0400);

    // Send AresPlot command PC -> MCU over RTT
    const cmdFrame = buildStartMonitorFrame([
      { address: 0x2000_0010, originalType: AresOriginalType.FLOAT32 },
    ]);
    await transport.write(cmdFrame);
    expect(Array.from(probe.mcuReadDown(cbOffset))).toEqual(Array.from(cmdFrame));

    // Push MCU -> PC response over RTT and wait briefly for adaptive poll
    probe.mcuWriteUp(cbOffset, new Uint8Array([0xa5, 0x82, 0x03, 0x00, 0x01, 0x00, 0x0c, 0x8c, 0x5a]));
    await new Promise((r) => setTimeout(r, 20));

    await transport.disconnect();
    const parser = new AresplotFrameParser();
    const events = receivedChunks.flatMap((c) => parser.feed(c));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'ack', ackCmdId: 1, status: 0, maxMonitorVars: 12 });
  });
});
