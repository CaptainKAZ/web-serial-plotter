import type {
  RamRegion,
  RttChannelInfo,
  RttControlBlockInfo,
} from '../types';
import type { SwdMemoryProbe } from './SwdMemoryProbe';

// "SEGGER RTT" (10 ASCII bytes) followed by 6 zero bytes in target SRAM control block
const RTT_MAGIC_ASCII = [0x53, 0x45, 0x47, 0x47, 0x45, 0x52, 0x20, 0x52, 0x54, 0x54] as const;

const HEADER_BYTES = 24; // acID[16] + MaxNumUpBuffers(int32) + MaxNumDownBuffers(int32)
const DESC_BYTES = 24;   // sName(4) + pBuffer(4) + SizeOfBuffer(4) + WrOff(4) + RdOff(4) + Flags(4)

export interface RttScanOptions {
  /** Direct `_SEGGER_RTT` address from ELF symbol table, if known (O(1) lookup). */
  elfRttSymbolAddress?: number | null;
  /** Writable RAM regions extracted from ELF sections/segments. */
  elfRamRegions?: RamRegion[];
  /** Fallback manual scan base address (default: 0x20000000). */
  manualStartAddress?: number;
  /** Fallback manual scan size in bytes (default: 128 KB). */
  manualScanSize?: number;
  /** Optional progress callback during multi-KB memory scan. */
  onProgress?: (scannedBytes: number, totalBytes: number, currentAddr: number) => void;
}

/**
 * SEGGER Real Time Transfer (RTT) protocol engine over SWD non-intrusive memory access.
 * Supports:
 * 1. O(1) ELF symbol instant lock-on + multi-region RAM scanning with cross-chunk overlap
 * 2. Strict descriptor pointer & offset validation (eliminates false matches on Flash init strings)
 * 3. Lock-free ring-buffer read (`aUp`) and atomic ring-buffer write (`aDown`) for full-duplex AresPlot!
 */
export class RttEngine {
  private readonly probe: SwdMemoryProbe;
  private controlBlock: RttControlBlockInfo | null = null;
  private readonly textDecoder = new TextDecoder('utf-8', { fatal: false });

  constructor(probe: SwdMemoryProbe) {
    this.probe = probe;
  }

  get info(): RttControlBlockInfo | null {
    return this.controlBlock;
  }

  async locateControlBlock(options: RttScanOptions = {}): Promise<RttControlBlockInfo> {
    // Path 1: Instant O(1) verification via ELF `_SEGGER_RTT` symbol address
    if (
      options.elfRttSymbolAddress !== null &&
      options.elfRttSymbolAddress !== undefined &&
      options.elfRttSymbolAddress > 0
    ) {
      const direct = await this.verifyControlBlockAt(options.elfRttSymbolAddress >>> 0);
      if (direct) {
        this.controlBlock = direct;
        return direct;
      }
    }

    // Path 2: Scan ELF writable RAM regions if available, otherwise manual RAM range
    const regions: RamRegion[] =
      options.elfRamRegions && options.elfRamRegions.length > 0
        ? options.elfRamRegions
        : [
            {
              name: 'SRAM',
              address: (options.manualStartAddress ?? 0x2000_0000) >>> 0,
              size: options.manualScanSize ?? 128 * 1024,
            },
          ];

    const totalBytes = regions.reduce((acc, r) => acc + r.size, 0);
    let scannedBytes = 0;
    const CHUNK_SIZE = 4096;
    const OVERLAP = 24; // Prevents missing a 16-byte magic string straddling a 4 KB boundary!

    for (const region of regions) {
      const regStart = region.address >>> 0;
      const regEnd = (regStart + region.size) >>> 0;
      let addr = regStart;

      while (addr < regEnd) {
        const readLen = Math.min(CHUNK_SIZE, regEnd - addr);
        let chunk: Uint8Array;
        try {
          chunk = await this.probe.readMemory(addr, readLen);
        } catch {
          // Skip unmapped memory holes gracefully
          addr = (addr + readLen) >>> 0;
          scannedBytes += readLen;
          continue;
        }

        const candidateOffsets = findMagicOffsets(chunk);
        for (const relOffset of candidateOffsets) {
          const candidateAddr = (addr + relOffset) >>> 0;
          const verified = await this.verifyControlBlockAt(candidateAddr);
          if (verified) {
            this.controlBlock = verified;
            return verified;
          }
        }

        scannedBytes += readLen;
        options.onProgress?.(Math.min(scannedBytes, totalBytes), totalBytes, addr);

        if (addr + readLen >= regEnd) {
          break;
        }
        addr = (addr + readLen - OVERLAP) >>> 0;
      }
    }

    throw new Error(
      'SEGGER RTT Control Block ("SEGGER RTT") not found in target RAM. Ensure firmware calls SEGGER_RTT_Init() and is running.'
    );
  }

  /**
   * Validates a candidate `_SEGGER_RTT` control block address and parses all Up/Down buffer descriptors.
   */
  async verifyControlBlockAt(cbAddr: number): Promise<RttControlBlockInfo | null> {
    let header: Uint8Array;
    try {
      header = await this.probe.readMemory(cbAddr, HEADER_BYTES);
    } catch {
      return null;
    }
    if (header.byteLength < HEADER_BYTES) return null;

    // 1. Check 10-byte "SEGGER RTT" + remaining 6 zero/padding bytes
    for (let i = 0; i < RTT_MAGIC_ASCII.length; i++) {
      if (header[i] !== RTT_MAGIC_ASCII[i]) return null;
    }
    for (let i = 10; i < 16; i++) {
      if (header[i] !== 0x00) return null;
    }

    const hView = new DataView(header.buffer, header.byteOffset, HEADER_BYTES);
    const maxUp = hView.getInt32(16, true);
    const maxDown = hView.getInt32(20, true);

    // Sanity bounds: genuine SEGGER_RTT configs have 1..16 up/down buffers
    if (maxUp < 1 || maxUp > 16 || maxDown < 0 || maxDown > 16) {
      return null;
    }

    const totalDescs = maxUp + maxDown;
    const descBytes = await this.probe.readMemory(
      (cbAddr + HEADER_BYTES) >>> 0,
      totalDescs * DESC_BYTES
    );
    const dView = new DataView(descBytes.buffer, descBytes.byteOffset, descBytes.byteLength);

    const upChannels: RttChannelInfo[] = [];
    const downChannels: RttChannelInfo[] = [];
    let hasAtLeastOneValidRing = false;

    for (let i = 0; i < totalDescs; i++) {
      const base = i * DESC_BYTES;
      const namePtr = dView.getUint32(base + 0, true);
      const pBuffer = dView.getUint32(base + 4, true);
      const sizeOfBuffer = dView.getUint32(base + 8, true);
      const wrOff = dView.getUint32(base + 12, true);
      const rdOff = dView.getUint32(base + 16, true);
      const flags = dView.getUint32(base + 20, true);

      // Active channel descriptor validation
      if (pBuffer !== 0 || sizeOfBuffer !== 0) {
        if (
          sizeOfBuffer < 8 ||
          sizeOfBuffer > 262_144 ||
          wrOff >= sizeOfBuffer ||
          rdOff >= sizeOfBuffer
        ) {
          return null; // Corrupted / uninitialized flash image copy!
        }
        hasAtLeastOneValidRing = true;
      }

      const direction = i < maxUp ? 'up' : 'down';
      const chIndex = i < maxUp ? i : i - maxUp;
      const name = await this.tryReadChannelName(namePtr, `${direction.toUpperCase()}_${chIndex}`);

      const chInfo: RttChannelInfo = {
        index: chIndex,
        direction,
        name,
        bufferAddr: pBuffer,
        sizeOfBuffer,
        flags,
      };
      if (direction === 'up') upChannels.push(chInfo);
      else downChannels.push(chInfo);
    }

    if (!hasAtLeastOneValidRing) {
      return null;
    }

    return {
      address: cbAddr >>> 0,
      maxNumUpBuffers: maxUp,
      maxNumDownBuffers: maxDown,
      upChannels,
      downChannels,
    };
  }

  /**
   * Non-intrusive Up-Buffer (`MCU -> Host`) poll.
   * Reads newly written bytes from `aUp[channelIndex]` and advances `RdOff` in target RAM.
   */
  async pollUpChannel(channelIndex = 0): Promise<Uint8Array> {
    const cb = this.requireControlBlock();
    if (channelIndex < 0 || channelIndex >= cb.maxNumUpBuffers) {
      throw new RangeError(`RTT Up channel ${channelIndex} out of range (max=${cb.maxNumUpBuffers}).`);
    }

    const descAddr = (cb.address + HEADER_BYTES + channelIndex * DESC_BYTES) >>> 0;
    const rawDesc = await this.probe.readMemory(descAddr, DESC_BYTES);
    const dv = new DataView(rawDesc.buffer, rawDesc.byteOffset, DESC_BYTES);

    const pBuffer = dv.getUint32(4, true);
    const size = dv.getUint32(8, true);
    const wrOff = dv.getUint32(12, true);
    const rdOff = dv.getUint32(16, true);

    if (pBuffer === 0 || size === 0 || wrOff === rdOff) {
      return new Uint8Array(0);
    }
    if (wrOff >= size || rdOff >= size) {
      throw new Error(`RTT Up[${channelIndex}] ring pointer corrupted (wr=${wrOff}, rd=${rdOff}, size=${size}).`);
    }

    let out: Uint8Array;
    if (wrOff > rdOff) {
      out = await this.probe.readMemory((pBuffer + rdOff) >>> 0, wrOff - rdOff);
    } else {
      // Ring buffer wrap-around: [rdOff .. size) followed by [0 .. wrOff)
      const tailLen = size - rdOff;
      const tail = await this.probe.readMemory((pBuffer + rdOff) >>> 0, tailLen);
      const head = wrOff > 0 ? await this.probe.readMemory(pBuffer, wrOff) : new Uint8Array(0);
      out = new Uint8Array(tail.byteLength + head.byteLength);
      out.set(tail, 0);
      out.set(head, tail.byteLength);
    }

    // Commit new RdOff (offset +16 inside SEGGER_RTT_BUFFER_UP) atomically via 32-bit write
    await this.probe.writeUint32((descAddr + 16) >>> 0, wrOff);
    return out;
  }

  /**
   * Non-intrusive Down-Buffer (`Host -> MCU`) ring write.
   * Writes AresPlot commands / terminal input into `aDown[channelIndex]` and commits `WrOff` last.
   * Returns number of bytes written.
   */
  async writeDownChannel(data: Uint8Array, channelIndex = 0): Promise<number> {
    if (data.byteLength === 0) return 0;
    const cb = this.requireControlBlock();
    if (channelIndex < 0 || channelIndex >= cb.maxNumDownBuffers) {
      throw new RangeError(
        `RTT Down channel ${channelIndex} out of range (max=${cb.maxNumDownBuffers}).`
      );
    }

    const descAddr =
      (cb.address + HEADER_BYTES + (cb.maxNumUpBuffers + channelIndex) * DESC_BYTES) >>> 0;
    const rawDesc = await this.probe.readMemory(descAddr, DESC_BYTES);
    const dv = new DataView(rawDesc.buffer, rawDesc.byteOffset, DESC_BYTES);

    const pBuffer = dv.getUint32(4, true);
    const size = dv.getUint32(8, true);
    const wrOff = dv.getUint32(12, true);
    const rdOff = dv.getUint32(16, true);

    if (pBuffer === 0 || size <= 1) {
      throw new Error(`RTT Down[${channelIndex}] buffer is not configured on target MCU.`);
    }

    const avail =
      rdOff > wrOff ? rdOff - wrOff - 1 : size - (wrOff - rdOff) - 1;
    if (avail < data.byteLength) {
      throw new Error(
        `RTT Down[${channelIndex}] buffer full (${avail} bytes free, needed ${data.byteLength}).`
      );
    }

    const firstChunkLen = Math.min(data.byteLength, size - wrOff);
    const secondChunkLen = data.byteLength - firstChunkLen;

    await this.probe.writeMemory((pBuffer + wrOff) >>> 0, data.subarray(0, firstChunkLen));
    if (secondChunkLen > 0) {
      await this.probe.writeMemory(pBuffer, data.subarray(firstChunkLen));
    }

    const nextWrOff = (wrOff + data.byteLength) % size;
    // Commit new WrOff (offset +12 inside SEGGER_RTT_BUFFER_DOWN) only AFTER payload is in RAM
    await this.probe.writeUint32((descAddr + 12) >>> 0, nextWrOff);
    return data.byteLength;
  }

  private requireControlBlock(): RttControlBlockInfo {
    if (!this.controlBlock) {
      throw new Error('RTT Control Block has not been located yet.');
    }
    return this.controlBlock;
  }

  private async tryReadChannelName(namePtr: number, fallback: string): Promise<string> {
    if (namePtr === 0) return fallback;
    try {
      const raw = await this.probe.readMemory(namePtr, 24);
      const nul = raw.indexOf(0);
      const slice = nul === -1 ? raw : raw.subarray(0, nul);
      const decoded = this.textDecoder.decode(slice).trim();
      return /^[\x20-\x7e]+$/.test(decoded) && decoded.length > 0 ? decoded : fallback;
    } catch {
      return fallback;
    }
  }
}

function findMagicOffsets(buf: Uint8Array): number[] {
  const hits: number[] = [];
  const limit = buf.length - 16;
  outer: for (let i = 0; i <= limit; i++) {
    if (buf[i] !== 0x53) continue; // 'S'
    for (let k = 1; k < RTT_MAGIC_ASCII.length; k++) {
      if (buf[i + k] !== RTT_MAGIC_ASCII[k]) continue outer;
    }
    for (let z = 10; z < 16; z++) {
      if (buf[i + z] !== 0x00) continue outer;
    }
    hits.push(i);
  }
  return hits;
}
