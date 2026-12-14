/**
 * Non-intrusive SWD / AHB-AP target memory access interface.
 * Implementations read & write target SRAM while the MCU CPU continues running at full speed.
 */
export interface SwdMemoryProbe {
  readonly name: string;
  readonly isConnected: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  readMemory(address: number, length: number): Promise<Uint8Array>;
  writeMemory(address: number, data: Uint8Array): Promise<void>;
  readUint32(address: number): Promise<number>;
  writeUint32(address: number, value: number): Promise<void>;
}

/**
 * ARM CoreSight AHB-AP TAR auto-increment wraps at 1 KB (0x400) boundaries!
 * This helper safely splits arbitrary unaligned byte reads into 32-bit aligned chunks
 * that NEVER cross a 1 KB (0x400) TAR page boundary.
 */
export async function readMemoryViaAligned32(
  address: number,
  length: number,
  readAlignedWords: (alignedAddr: number, wordCount: number) => Promise<Uint32Array>,
  maxBlockBytes = 1024
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0);

  const startAddr = address >>> 0;
  const endAddr = (startAddr + length) >>> 0;
  const alignedStart = (startAddr & ~3) >>> 0;
  const alignedEnd = ((endAddr + 3) & ~3) >>> 0;
  const totalAlignedBytes = alignedEnd - alignedStart;

  const alignedBuf = new Uint8Array(totalAlignedBytes);
  let cursor = alignedStart;
  let destOffset = 0;

  while (cursor < alignedEnd) {
    // Respect both maxBlockBytes and the next 0x400 (1024-byte) TAR auto-increment boundary
    const nextTarBoundary = ((cursor + 0x400) & ~0x3ff) >>> 0;
    const chunkBytes = Math.min(
      alignedEnd - cursor,
      maxBlockBytes,
      nextTarBoundary - cursor
    );
    const wordCount = chunkBytes >>> 2;
    const words = await readAlignedWords(cursor, wordCount);
    const dv = new DataView(alignedBuf.buffer, destOffset, chunkBytes);
    for (let i = 0; i < wordCount; i++) {
      dv.setUint32(i * 4, words[i], true);
    }
    cursor = (cursor + chunkBytes) >>> 0;
    destOffset += chunkBytes;
  }

  const headPad = startAddr - alignedStart;
  return alignedBuf.slice(headPad, headPad + length);
}

/**
 * Safely writes arbitrary unaligned byte buffers using 32-bit aligned block writes
 * (never crossing a 0x400 TAR boundary), performing read-modify-write on unaligned head/tail words.
 */
export async function writeMemoryViaAligned32(
  address: number,
  data: Uint8Array,
  readWord: (alignedAddr: number) => Promise<number>,
  writeAlignedWords: (alignedAddr: number, words: Uint32Array) => Promise<void>,
  maxBlockBytes = 1024
): Promise<void> {
  if (data.byteLength === 0) return;

  let curAddr = address >>> 0;
  let offset = 0;
  let remaining = data.byteLength;

  // 1. Unaligned head bytes (1..3 bytes) via read-modify-write on 32-bit word
  const headMisalign = curAddr & 3;
  if (headMisalign !== 0) {
    const wordAddr = (curAddr & ~3) >>> 0;
    let wordVal = await readWord(wordAddr);
    const bytesInHead = Math.min(4 - headMisalign, remaining);
    for (let b = 0; b < bytesInHead; b++) {
      const shift = (headMisalign + b) * 8;
      wordVal = (wordVal & ~(0xff << shift)) | (data[offset + b] << shift);
    }
    await writeAlignedWords(wordAddr, new Uint32Array([wordVal >>> 0]));
    curAddr = (curAddr + bytesInHead) >>> 0;
    offset += bytesInHead;
    remaining -= bytesInHead;
  }

  // 2. 32-bit aligned body chunks respecting 0x400 TAR boundary
  const fullWordBytes = remaining & ~3;
  let bodyEndOffset = offset + fullWordBytes;
  while (offset < bodyEndOffset) {
    const nextTarBoundary = ((curAddr + 0x400) & ~0x3ff) >>> 0;
    const chunkBytes = Math.min(
      bodyEndOffset - offset,
      maxBlockBytes,
      nextTarBoundary - curAddr
    );
    const wordCount = chunkBytes >>> 2;
    const words = new Uint32Array(wordCount);
    const dv = new DataView(data.buffer, data.byteOffset + offset, chunkBytes);
    for (let i = 0; i < wordCount; i++) {
      words[i] = dv.getUint32(i * 4, true);
    }
    await writeAlignedWords(curAddr, words);
    curAddr = (curAddr + chunkBytes) >>> 0;
    offset += chunkBytes;
    remaining -= chunkBytes;
  }

  // 3. Unaligned tail bytes (1..3 bytes) via read-modify-write
  if (remaining > 0) {
    let wordVal = await readWord(curAddr);
    for (let b = 0; b < remaining; b++) {
      const shift = b * 8;
      wordVal = (wordVal & ~(0xff << shift)) | (data[offset + b] << shift);
    }
    await writeAlignedWords(curAddr, new Uint32Array([wordVal >>> 0]));
  }
}
