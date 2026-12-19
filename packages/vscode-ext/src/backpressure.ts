import type { BackpressureStats } from './api';

export const FLUSH_INTERVAL_MS = 16; // 60Hz coalescing flusher
export const MAX_IN_FLIGHT_BATCHES = 3; // 3-frame sliding window backpressure
export const RING_BUFFER_CAPACITY = 256 * 1024; // Fixed 256KB ring buffer (strict O(1) memory)

/**
 * Runtime-universal Base64 encoder (works in both Node Desktop and Browser Web Worker).
 * Uses chunked String.fromCharCode in browser to prevent call-stack overflow on 256KB frames.
 */
export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const nodeBuffer = globalThis.Buffer;
  if (nodeBuffer && typeof nodeBuffer.from === 'function') {
    return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

/**
 * Runtime-universal Base64 decoder (works in both Node Desktop and Browser Web Worker).
 */
export function decodeBase64(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const nodeBuffer = globalThis.Buffer;
  if (nodeBuffer && typeof nodeBuffer.from === 'function') {
    const buf = nodeBuffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Fixed-capacity byte ring buffer with strict O(1) memory allocation.
 * When incoming data exceeds available capacity, oldest unread bytes are dropped
 * so the oscilloscope always stays live with the freshest telemetry, and dropped
 * byte counts are tracked accurately.
 */
export class FixedByteRingBuffer {
  private readonly buffer: Uint8Array;
  private head = 0;
  private tail = 0;
  private count = 0;
  private droppedBytes = 0;

  constructor(readonly capacity: number = RING_BUFFER_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`FixedByteRingBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.buffer = new Uint8Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  get totalDroppedBytes(): number {
    return this.droppedBytes;
  }

  write(chunk: Uint8Array): number {
    const len = chunk.byteLength;
    if (len === 0) return 0;

    let srcOffset = 0;
    let remaining = len;

    // If single chunk exceeds total capacity, keep only its trailing `capacity` bytes.
    if (remaining > this.capacity) {
      const overflow = remaining - this.capacity;
      this.droppedBytes += overflow;
      srcOffset = overflow;
      remaining = this.capacity;
    }

    // Evict oldest unread bytes if not enough free space.
    const free = this.capacity - this.count;
    if (remaining > free) {
      const evict = remaining - free;
      this.head = (this.head + evict) % this.capacity;
      this.count -= evict;
      this.droppedBytes += evict;
    }

    const firstPart = Math.min(remaining, this.capacity - this.tail);
    this.buffer.set(chunk.subarray(srcOffset, srcOffset + firstPart), this.tail);
    const secondPart = remaining - firstPart;
    if (secondPart > 0) {
      this.buffer.set(chunk.subarray(srcOffset + firstPart, srcOffset + remaining), 0);
    }

    this.tail = (this.tail + remaining) % this.capacity;
    this.count += remaining;
    return remaining;
  }

  drain(): Uint8Array {
    if (this.count === 0) return new Uint8Array(0);
    const out = new Uint8Array(this.count);
    const firstPart = Math.min(this.count, this.capacity - this.head);
    out.set(this.buffer.subarray(this.head, this.head + firstPart), 0);
    const secondPart = this.count - firstPart;
    if (secondPart > 0) {
      out.set(this.buffer.subarray(0, secondPart), firstPart);
    }
    this.head = 0;
    this.tail = 0;
    this.count = 0;
    return out;
  }

  clear(): void {
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }
}

export interface EmittedStreamBatch {
  seq: number;
  bytes: Uint8Array;
  payloadBase64: string;
  byteLength: number;
  timestampMs: number;
  droppedRawBytes: number;
}

export interface StreamCoalescerOptions {
  flushIntervalMs?: number;
  maxInFlightBatches?: number;
  ringBufferCapacity?: number;
  onEmit: (batch: EmittedStreamBatch) => void;
  /** Optional encoder hook (can skip Base64 when BroadcastChannel direct mode is active). */
  encodePayload?: boolean;
  /** Optional readiness gate; when false, bytes stay coalesced in the ring buffer instead of being drained. */
  canEmit?: () => boolean;
}

/**
 * 60Hz coalescing stream pipeline with 3-frame sliding-window backpressure
 * and a fixed 256KB ring buffer.
 */
export class StreamCoalescer {
  private readonly ring: FixedByteRingBuffer;
  private readonly flushIntervalMs: number;
  private readonly maxInFlightBatches: number;
  private readonly encodePayload: boolean;
  private readonly canEmit: () => boolean;
  private readonly onEmit: (batch: EmittedStreamBatch) => void;
  private readonly inFlightSeq = new Set<number>();

  private nextSeq = 1;
  private totalIngestedBytes = 0;
  private lastTimestampMs = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: StreamCoalescerOptions) {
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
    this.maxInFlightBatches = options.maxInFlightBatches ?? MAX_IN_FLIGHT_BATCHES;
    this.encodePayload = options.encodePayload ?? true;
    this.canEmit = options.canEmit ?? (() => true);
    this.ring = new FixedByteRingBuffer(options.ringBufferCapacity ?? RING_BUFFER_CAPACITY);
    this.onEmit = options.onEmit;
  }

  enqueue(chunk: Uint8Array, timestampMs: number = Date.now()): void {
    if (this.disposed || chunk.byteLength === 0) return;
    this.totalIngestedBytes += chunk.byteLength;
    this.lastTimestampMs = timestampMs;
    this.ring.write(chunk);
    this.scheduleFlush();
  }

  /**
   * Acknowledges receipt of a previously emitted batch sequence number.
   * Immediately flushes buffered telemetry if more data is waiting.
   */
  ack(seq: number): void {
    if (this.disposed) return;
    const removed = this.inFlightSeq.delete(seq);
    if (removed && this.ring.length > 0 && this.inFlightSeq.size < this.maxInFlightBatches) {
      this.flushNow();
    }
  }

  /**
   * Resets in-flight window (e.g. when a Webview panel is recreated/reloaded).
   */
  resetWindow(): void {
    this.inFlightSeq.clear();
    if (this.ring.length > 0) {
      this.scheduleFlush();
    }
  }

  flushNow(): boolean {
    this.clearTimer();
    if (this.disposed) return false;
    if (this.ring.length === 0) return false;
    if (!this.canEmit()) return false;
    if (this.inFlightSeq.size >= this.maxInFlightBatches) return false;

    const bytes = this.ring.drain();
    const seq = this.nextSeq++;
    this.inFlightSeq.add(seq);

    this.onEmit({
      seq,
      bytes,
      payloadBase64: this.encodePayload ? encodeBase64(bytes) : '',
      byteLength: bytes.byteLength,
      timestampMs: this.lastTimestampMs || Date.now(),
      droppedRawBytes: this.ring.totalDroppedBytes,
    });
    return true;
  }

  getStats(): BackpressureStats {
    return {
      inFlightBatches: this.inFlightSeq.size,
      droppedRawBytes: this.ring.totalDroppedBytes,
      totalIngestedBytes: this.totalIngestedBytes,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.inFlightSeq.clear();
    this.ring.clear();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, this.flushIntervalMs);
  }

  private clearTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
}

declare global {
  // Minimal global Buffer declaration for universal Node/Browser compilation without @types/node.
  // eslint-disable-next-line no-var
  var Buffer:
    | {
        from(
          arrayBuffer: ArrayBufferLike,
          byteOffset?: number,
          length?: number
        ): { toString(encoding: 'base64'): string };
        from(str: string, encoding: 'base64'): { buffer: ArrayBufferLike; byteOffset: number; byteLength: number };
      }
    | undefined;
}
