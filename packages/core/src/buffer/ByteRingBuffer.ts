/**
 * Growable byte buffer with read-offset cursor compaction to avoid per-chunk allocation
 * and O(N) copying on every incoming serial/RTT packet.
 */
export class ByteRingBuffer {
  private buf: Uint8Array;
  private readPos = 0;
  private writePos = 0;

  constructor(initialCapacity = 16384) {
    this.buf = new Uint8Array(Math.max(64, initialCapacity));
  }

  get length(): number {
    return this.writePos - this.readPos;
  }

  get capacity(): number {
    return this.buf.length;
  }

  clear(): void {
    this.readPos = 0;
    this.writePos = 0;
  }

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.ensureWritable(chunk.byteLength);
    this.buf.set(chunk, this.writePos);
    this.writePos += chunk.byteLength;
  }

  /**
   * Zero-copy view of currently readable bytes.
   * Valid until the next append() or clear().
   */
  view(): Uint8Array {
    return this.buf.subarray(this.readPos, this.writePos);
  }

  peekByte(offset = 0): number {
    if (offset < 0 || offset >= this.length) {
      throw new RangeError(`Offset ${offset} out of bounds (length=${this.length})`);
    }
    return this.buf[this.readPos + offset];
  }

  peekUint16LE(offset: number): number {
    if (offset < 0 || offset + 2 > this.length) {
      throw new RangeError(`Offset ${offset} out of bounds for Uint16`);
    }
    const base = this.readPos + offset;
    return this.buf[base] | (this.buf[base + 1] << 8);
  }

  indexOfByte(byte: number, fromOffset = 0): number {
    const len = this.length;
    for (let i = Math.max(0, fromOffset); i < len; i++) {
      if (this.buf[this.readPos + i] === byte) {
        return i;
      }
    }
    return -1;
  }

  indexOfSequence(seq: ArrayLike<number>, fromOffset = 0): number {
    const seqLen = seq.length;
    if (seqLen === 0) return 0;
    const maxStart = this.length - seqLen;
    if (maxStart < fromOffset) return -1;

    const firstByte = seq[0];
    outer: for (let i = Math.max(0, fromOffset); i <= maxStart; i++) {
      const base = this.readPos + i;
      if (this.buf[base] !== firstByte) continue;
      for (let k = 1; k < seqLen; k++) {
        if (this.buf[base + k] !== seq[k]) {
          continue outer;
        }
      }
      return i;
    }
    return -1;
  }

  /**
   * Copies out [0, count) bytes into a fresh Uint8Array and advances readPos.
   */
  readCopy(count: number): Uint8Array {
    const actual = Math.min(Math.max(0, count), this.length);
    const out = this.buf.slice(this.readPos, this.readPos + actual);
    this.consume(actual);
    return out;
  }

  consume(count: number): void {
    if (count <= 0) return;
    this.readPos += Math.min(count, this.length);
    if (this.readPos === this.writePos) {
      this.readPos = 0;
      this.writePos = 0;
    } else if (this.readPos > (this.buf.length >>> 1)) {
      // Compact lazily only when readPos passes 50% capacity
      this.compact();
    }
  }

  private compact(): void {
    const unread = this.length;
    if (unread > 0 && this.readPos > 0) {
      this.buf.copyWithin(0, this.readPos, this.writePos);
    }
    this.readPos = 0;
    this.writePos = unread;
  }

  private ensureWritable(needed: number): void {
    const tailAvailable = this.buf.length - this.writePos;
    if (tailAvailable >= needed) return;

    const unread = this.length;
    if (this.buf.length - unread >= needed) {
      this.compact();
      return;
    }

    let nextCap = this.buf.length * 2;
    while (nextCap < unread + needed) {
      nextCap *= 2;
    }
    const nextBuf = new Uint8Array(nextCap);
    if (unread > 0) {
      nextBuf.set(this.buf.subarray(this.readPos, this.writePos), 0);
    }
    this.buf = nextBuf;
    this.readPos = 0;
    this.writePos = unread;
  }
}
