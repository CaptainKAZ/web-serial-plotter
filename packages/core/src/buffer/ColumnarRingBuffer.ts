import type { ChannelStatistics } from '../types';

export interface DownsampledSeries {
  timestamps: Float64Array;
  channels: Float32Array[];
}

export type VirtualColumnEvaluator = (getValue: (ch: number) => number, outIndex: number) => number;

export type VirtualLayoutChangedCallback = (physicalCount: number, virtualCount: number) => void;

/**
 * Zero-GC Columnar Ring Buffer for multi-channel time-series samples.
 * Stores timestamps in Float64Array, physical columns in [0..P-1], virtual columns in [P..P+V-1],
 * and optional Float64 high-precision physical bypass columns for sub-microsecond accuracy.
 * Insertion and wrap-around overwrite are strictly O(1) with zero object allocations.
 */
export class ColumnarRingBuffer {
  private capacity: number;
  private timestamps: Float64Array;
  private channels: Float32Array[] = [];
  private physCount = 0; // Physical columns occupy [0..physCount-1]
  private virtCount = 0; // Virtual columns occupy [physCount..physCount+virtCount-1]
  private head = 0; // Next write physical index [0, capacity)
  private count = 0; // Current valid sample count [0, capacity]
  private totalWritten = 0; // Monotonically increasing write sequence
  private timeShiftMs = 0; // Seamless monotonic timeline offset when upstream clock resets/rebases
  private latestValues: Float32Array = new Float32Array(0);
  private readonly highPrecColumns: Map<number, Float64Array> = new Map();

  /**
   * Set to true whenever incoming physical channels expand while virtual columns exist,
   * signaling outer layers to recompile/rebind expressions and recompute virtual columns.
   */
  public virtualLayoutChanged = false;

  /**
   * Optional callback fired immediately when physical channel expansion shifts virtual columns.
   */
  public onVirtualLayoutChanged?: VirtualLayoutChangedCallback;

  constructor(capacity = 120_000, initialChannels = 0) {
    this.capacity = Math.max(64, Math.floor(capacity));
    this.timestamps = new Float64Array(this.capacity);
    if (initialChannels > 0) {
      this.ensurePhysicalChannels(initialChannels);
    }
  }

  get length(): number {
    return this.count;
  }

  get maxCapacity(): number {
    return this.capacity;
  }

  get channelCount(): number {
    return this.channels.length;
  }

  get physicalChannelCount(): number {
    return this.physCount;
  }

  get virtualChannelCount(): number {
    return this.virtCount;
  }

  /**
   * Monotonic sequence number of total points ever appended since last clear().
   * Useful for WebGL / Canvas consumers to fetch only incremental points [lastSeq, totalSeq).
   */
  get writeSequence(): number {
    return this.totalWritten;
  }

  /**
   * Returns whether the virtual column layout changed since last consume/recompute and clears the flag.
   */
  consumeVirtualLayoutChanged(): boolean {
    const changed = this.virtualLayoutChanged;
    this.virtualLayoutChanged = false;
    return changed;
  }

  /**
   * Enables a Float64 bypass storage for a physical column so microsecond timestamps or
   * high-dynamic-range counters are never truncated by Float32's 24-bit mantissa.
   */
  enableHighPrecisionColumn(ch: number): void {
    const colIndex = Math.floor(ch);
    if (colIndex < 0) {
      throw new RangeError(`High-precision column index must be >= 0, got ${ch}`);
    }
    if (this.highPrecColumns.has(colIndex)) return;

    const f64Col = new Float64Array(this.capacity);
    f64Col.fill(Number.NaN);

    // Seed from existing Float32 history if samples already exist for this physical column
    if (this.count > 0 && colIndex < this.physCount) {
      const src = this.channels[colIndex];
      const cap = this.capacity;
      const start = this.count === cap ? this.head : 0;
      for (let i = 0; i < this.count; i++) {
        let phys = start + i;
        if (phys >= cap) phys -= cap;
        f64Col[phys] = src[phys];
      }
    }

    this.highPrecColumns.set(colIndex, f64Col);
  }

  hasHighPrecisionColumn(ch: number): boolean {
    return this.highPrecColumns.has(ch);
  }

  getHighPrecValueAt(ch: number, logicalIndex: number): number {
    const f64Col = this.highPrecColumns.get(ch);
    if (f64Col !== undefined) {
      return f64Col[this.physicalIndex(logicalIndex)];
    }
    return this.getChannelValueAt(ch, logicalIndex);
  }

  /**
   * Adjusts the number of virtual columns [P..P+V-1] without losing any physical history.
   */
  setVirtualChannelCount(vCount: number): void {
    const nextV = Math.max(0, Math.floor(vCount));
    if (nextV === this.virtCount) return;

    const targetTotal = this.physCount + nextV;
    if (nextV > this.virtCount) {
      for (let i = this.virtCount; i < nextV; i++) {
        const arr = new Float32Array(this.capacity);
        arr.fill(Number.NaN);
        this.channels.push(arr);
      }
    } else {
      this.channels.length = targetTotal;
    }

    const nextLatest = new Float32Array(targetTotal);
    nextLatest.fill(Number.NaN);
    const copyLen = Math.min(this.latestValues.length, targetTotal);
    if (copyLen > 0) {
      nextLatest.set(this.latestValues.subarray(0, copyLen));
    }
    this.latestValues = nextLatest;
    this.virtCount = nextV;
  }

  clear(keepChannelCount = false): void {
    this.head = 0;
    this.count = 0;
    this.totalWritten = 0;
    this.timeShiftMs = 0;
    this.virtualLayoutChanged = false;
    if (!keepChannelCount) {
      this.channels = [];
      this.physCount = 0;
      this.virtCount = 0;
      this.latestValues = new Float32Array(0);
      this.highPrecColumns.clear();
    } else {
      this.latestValues.fill(Number.NaN);
      for (const col of this.highPrecColumns.values()) {
        col.fill(Number.NaN);
      }
    }
  }

  resizeCapacity(newCapacity: number): void {
    const nextCap = Math.max(64, Math.floor(newCapacity));
    if (nextCap === this.capacity) return;

    const keepCount = Math.min(this.count, nextCap);
    const nextTs = new Float64Array(nextCap);
    const nextChannels = this.channels.map(() => new Float32Array(nextCap));
    const nextHighPrec = new Map<number, Float64Array>();
    for (const ch of this.highPrecColumns.keys()) {
      const arr = new Float64Array(nextCap);
      arr.fill(Number.NaN);
      nextHighPrec.set(ch, arr);
    }

    for (let i = 0; i < keepCount; i++) {
      const logicalIdx = this.count - keepCount + i;
      const physIdx = this.physicalIndex(logicalIdx);
      nextTs[i] = this.timestamps[physIdx];
      for (let ch = 0; ch < nextChannels.length; ch++) {
        nextChannels[ch][i] = this.channels[ch][physIdx];
      }
      for (const [ch, oldCol] of this.highPrecColumns.entries()) {
        nextHighPrec.get(ch)![i] = oldCol[physIdx];
      }
    }

    this.capacity = nextCap;
    this.timestamps = nextTs;
    this.channels = nextChannels;
    this.highPrecColumns.clear();
    for (const [ch, arr] of nextHighPrec.entries()) {
      this.highPrecColumns.set(ch, arr);
    }
    this.count = keepCount;
    this.head = keepCount % nextCap;
  }

  /**
   * Backward-compatible channel expansion helper.
   * Ensures at least `targetChannels` physical columns exist without overwriting virtual columns.
   */
  ensureChannels(targetChannels: number): void {
    if (targetChannels <= this.physCount) return;
    this.ensurePhysicalChannels(targetChannels);
  }

  private ensurePhysicalChannels(targetPhys: number): void {
    const nextP = Math.floor(targetPhys);
    if (nextP <= this.physCount) return;

    const prevP = this.physCount;
    const vCount = this.virtCount;
    const delta = nextP - prevP;

    const newCols: Float32Array[] = [];
    for (let i = 0; i < delta; i++) {
      const arr = new Float32Array(this.capacity);
      arr.fill(Number.NaN);
      newCols.push(arr);
    }

    if (vCount > 0) {
      // Insert new physical columns at P, shifting existing virtual columns smoothly to [P_new .. P_new + V - 1]
      this.channels.splice(prevP, 0, ...newCols);
      const nextLatest = new Float32Array(nextP + vCount);
      nextLatest.fill(Number.NaN);
      if (prevP > 0) {
        nextLatest.set(this.latestValues.subarray(0, prevP), 0);
      }
      nextLatest.set(this.latestValues.subarray(prevP, prevP + vCount), nextP);
      this.latestValues = nextLatest;
      this.physCount = nextP;
      this.virtualLayoutChanged = true;
      this.onVirtualLayoutChanged?.(nextP, vCount);
    } else {
      for (let i = 0; i < newCols.length; i++) {
        this.channels.push(newCols[i]);
      }
      const nextLatest = new Float32Array(nextP);
      nextLatest.fill(Number.NaN);
      if (this.latestValues.length > 0) {
        nextLatest.set(this.latestValues);
      }
      this.latestValues = nextLatest;
      this.physCount = nextP;
    }
  }

  /**
   * Inserts a NaN segment-break marker when resuming capture after a pause,
   * so waveform renderers cleanly break LINE_STRIP segments instead of drawing a diagonal line across the pause gap!
   * Uses the last recorded sample timestamp by default so monotonic timestamp ordering is strictly preserved
   * across main-thread and Web Worker clock domains.
   */
  pushBreak(timestampMs?: number): void {
    if (this.count === 0 || this.channels.length === 0) return;
    // Avoid stacking duplicate consecutive breaks
    const lastPhys = this.physicalIndex(this.count - 1);
    let lastAllNaN = true;
    for (let ch = 0; ch < this.channels.length; ch++) {
      if (Number.isFinite(this.channels[ch][lastPhys])) {
        lastAllNaN = false;
        break;
      }
    }
    if (lastAllNaN) return;

    const lastTs = this.timestamps[lastPhys];
    // Anchor break right at lastTs (or clamped >= lastTs ONLY if explicitly requested in tests)
    // Defaulting to lastTs prevents main-thread performance.now() from ever jumping ahead of Worker timestamps!
    const breakTs =
      timestampMs !== undefined && Number.isFinite(timestampMs) && timestampMs >= lastTs
        ? timestampMs
        : lastTs;

    const writeIdx = this.head;
    this.timestamps[writeIdx] = breakTs;
    for (let ch = 0; ch < this.channels.length; ch++) {
      this.channels[ch][writeIdx] = Number.NaN;
    }
    for (const col of this.highPrecColumns.values()) {
      col[writeIdx] = Number.NaN;
    }
    this.head = (writeIdx + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count++;
    }
    this.totalWritten++;
  }

  pushFrame(timestampMs: number, values: ArrayLike<number>): void {
    const numValues = values.length;
    if (numValues === 0) return;
    if (numValues > this.physCount) {
      this.ensurePhysicalChannels(numValues);
    }

    const lastTs = this.count > 0 ? this.timestamps[this.physicalIndex(this.count - 1)] : -Infinity;
    let shiftedTs = timestampMs + this.timeShiftMs;
    if (this.count > 0 && shiftedTs < lastTs) {
      this.timeShiftMs = lastTs - timestampMs + 1;
      shiftedTs = lastTs + 1;
    }

    const writeIdx = this.head;
    this.timestamps[writeIdx] = shiftedTs;

    const physCh = this.physCount;
    const totalCh = this.channels.length;
    for (let ch = 0; ch < physCh; ch++) {
      const val = ch < numValues ? values[ch] : Number.NaN;
      this.channels[ch][writeIdx] = val;
      if (ch < numValues && Number.isFinite(val)) {
        this.latestValues[ch] = val;
      }
    }
    for (let ch = physCh; ch < totalCh; ch++) {
      this.channels[ch][writeIdx] = Number.NaN;
    }
    if (this.highPrecColumns.size > 0) {
      for (const [ch, f64Col] of this.highPrecColumns.entries()) {
        f64Col[writeIdx] = ch < numValues ? values[ch] : Number.NaN;
      }
    }

    this.head = (writeIdx + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count++;
    }
    this.totalWritten++;
  }

  pushBatch(frames: ReadonlyArray<{ timestampMs: number; values: ArrayLike<number> }>): void {
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.values.length > 0) {
        this.pushFrame(f.timestampMs, f.values);
      }
    }
  }

  /**
   * Zero-GC flat TypedArray batch ingestion from Web Worker Transferables.
   * `values` is row-major [frame0_ch0..frame0_chK, frame1_ch0..frame1_chK, ...].
   * Optional `highPrecValues` maps physical column index -> Float64Array of length `frameCount`
   * to preserve full 53-bit integer precision (e.g. microsecond timestamps).
   */
  pushFlatBatch(
    timestamps: Float64Array,
    values: Float32Array,
    frameCount: number,
    strideChannels: number,
    highPrecValues?: Map<number, Float64Array> | Readonly<Record<number, Float64Array>>
  ): void {
    if (frameCount <= 0 || strideChannels <= 0) return;
    if (strideChannels > this.physCount) {
      this.ensurePhysicalChannels(strideChannels);
    }

    const physCh = this.physCount;
    const totalCh = this.channels.length;
    const cap = this.capacity;
    const hasHighPrec = this.highPrecColumns.size > 0;
    let writeIdx = this.head;
    let prevTs = this.count > 0 ? this.timestamps[this.physicalIndex(this.count - 1)] : -Infinity;

    for (let f = 0; f < frameCount; f++) {
      const rawTs = timestamps[f];
      let shiftedTs = rawTs + this.timeShiftMs;
      if (prevTs > -Infinity && shiftedTs < prevTs) {
        // Upstream clock source restarted from a smaller base: rebase smoothly without flattening delta-t!
        this.timeShiftMs = prevTs - rawTs + 1;
        shiftedTs = prevTs + 1;
      }
      prevTs = shiftedTs;
      this.timestamps[writeIdx] = shiftedTs;
      const base = f * strideChannels;
      for (let ch = 0; ch < physCh; ch++) {
        const val = ch < strideChannels ? values[base + ch] : Number.NaN;
        this.channels[ch][writeIdx] = val;
        if (ch < strideChannels && Number.isFinite(val)) {
          this.latestValues[ch] = val;
        }
      }
      for (let ch = physCh; ch < totalCh; ch++) {
        this.channels[ch][writeIdx] = Number.NaN;
      }
      if (hasHighPrec) {
        for (const [ch, f64Col] of this.highPrecColumns.entries()) {
          let hpArr: Float64Array | undefined;
          if (highPrecValues instanceof Map) {
            hpArr = highPrecValues.get(ch);
          } else if (highPrecValues !== undefined) {
            hpArr = highPrecValues[ch];
          }
          if (hpArr !== undefined && f < hpArr.length) {
            f64Col[writeIdx] = hpArr[f];
          } else {
            f64Col[writeIdx] = ch < strideChannels ? values[base + ch] : Number.NaN;
          }
        }
      }
      writeIdx++;
      if (writeIdx === cap) writeIdx = 0;
    }

    this.head = writeIdx;
    this.count = Math.min(cap, this.count + frameCount);
    this.totalWritten += frameCount;
  }

  /**
   * Recomputes all virtual columns [P..P+V-1] in place over the current `count` samples.
   * Skips all-NaN segment-break rows (checking physical columns) and updates `latestValues`.
   */
  recomputeVirtualColumns(evaluators: ReadonlyArray<VirtualColumnEvaluator>): void {
    const vCount = evaluators.length;
    if (vCount !== this.virtCount) {
      this.setVirtualChannelCount(vCount);
    }

    const pCount = this.physCount;
    // Reset virtual latest values before scanning
    for (let v = 0; v < vCount; v++) {
      this.latestValues[pCount + v] = Number.NaN;
    }

    if (this.count === 0 || vCount === 0) {
      this.virtualLayoutChanged = false;
      return;
    }

    const cols = this.channels;
    const totalCh = cols.length;
    const cap = this.capacity;
    const sampleCount = this.count;
    const start = sampleCount === cap ? this.head : 0;
    const latest = this.latestValues;

    let curPhys = 0;
    const getValue = (ch: number): number => {
      if (ch < 0 || ch >= totalCh) return Number.NaN;
      return cols[ch][curPhys];
    };

    for (let i = 0; i < sampleCount; i++) {
      curPhys = start + i;
      if (curPhys >= cap) curPhys -= cap;

      // Skip all-NaN break marker rows based on physical columns
      let hasFinitePhys = false;
      for (let p = 0; p < pCount; p++) {
        if (Number.isFinite(cols[p][curPhys])) {
          hasFinitePhys = true;
          break;
        }
      }

      if (!hasFinitePhys && pCount > 0) {
        for (let v = 0; v < vCount; v++) {
          cols[pCount + v][curPhys] = Number.NaN;
        }
        continue;
      }

      for (let v = 0; v < vCount; v++) {
        const outIdx = pCount + v;
        const val = evaluators[v](getValue, outIdx);
        cols[outIdx][curPhys] = val;
        if (Number.isFinite(val)) {
          latest[outIdx] = val;
        }
      }
    }

    this.virtualLayoutChanged = false;
  }

  /**
   * Fast binary-search range helper for WebGL / Canvas renderers.
   */
  findTimestampRange(minMs: number, maxMs: number): { start: number; end: number } {
    if (this.count === 0) return { start: 0, end: -1 };
    const start = Math.max(0, this.lowerBoundTimestamp(minMs) - 1);
    let lo = start;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timestamps[this.physicalIndex(mid)] <= maxMs) lo = mid + 1;
      else hi = mid;
    }
    return { start, end: Math.min(this.count - 1, lo) };
  }

  getLatestValues(): number[] {
    const out = new Array<number>(this.latestValues.length);
    for (let i = 0; i < this.latestValues.length; i++) {
      out[i] = this.latestValues[i];
    }
    return out;
  }

  getTimestampAt(logicalIndex: number): number {
    return this.timestamps[this.physicalIndex(logicalIndex)];
  }

  getChannelValueAt(channel: number, logicalIndex: number): number {
    if (channel < 0 || channel >= this.channels.length) return Number.NaN;
    return this.channels[channel][this.physicalIndex(logicalIndex)];
  }

  /**
   * Iterates over newly written points since `sinceSequence` without allocating arrays.
   * Returns the new `writeSequence`.
   */
  forEachSince(
    sinceSequence: number,
    visitor: (timestampMs: number, channelGetter: (ch: number) => number, numChannels: number) => void
  ): number {
    if (this.count === 0 || sinceSequence >= this.totalWritten) {
      return this.totalWritten;
    }
    const availableDelta = Math.min(this.count, this.totalWritten - Math.max(0, sinceSequence));
    const startLogical = this.count - availableDelta;
    const numCh = this.channels.length;

    for (let i = startLogical; i < this.count; i++) {
      const phys = this.physicalIndex(i);
      visitor(this.timestamps[phys], (ch) => this.channels[ch][phys], numCh);
    }
    return this.totalWritten;
  }

  /**
   * Computes statistics per channel over the most recent `windowDurationMs`
   * (or the entire buffer if `windowDurationMs` is omitted / <= 0).
   */
  computeStatistics(channelNames: string[] = [], windowDurationMs?: number): ChannelStatistics[] {
    const numCh = this.channels.length;
    if (numCh === 0 || this.count === 0) {
      return [];
    }

    let startLogical = 0;
    if (windowDurationMs && windowDurationMs > 0) {
      const latestTs = this.getTimestampAt(this.count - 1);
      const minTs = latestTs - windowDurationMs;
      startLogical = this.lowerBoundTimestamp(minTs);
    }

    const stats: ChannelStatistics[] = [];
    for (let ch = 0; ch < numCh; ch++) {
      const col = this.channels[ch];
      let validCount = 0;
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      let sum = 0;
      let sumSq = 0;
      let latest: number | null = null;

      for (let i = startLogical; i < this.count; i++) {
        const v = col[this.physicalIndex(i)];
        if (!Number.isFinite(v)) continue;
        validCount++;
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        sumSq += v * v;
        latest = v;
      }

      if (validCount === 0) {
        stats.push({
          channelIndex: ch,
          name: channelNames[ch] || `CH${ch + 1}`,
          count: 0,
          latest: null,
          min: 0,
          max: 0,
          mean: 0,
          std: 0,
          rms: 0,
          peakToPeak: 0,
        });
      } else {
        const mean = sum / validCount;
        const variance = Math.max(0, sumSq / validCount - mean * mean);
        stats.push({
          channelIndex: ch,
          name: channelNames[ch] || `CH${ch + 1}`,
          count: validCount,
          latest,
          min,
          max,
          mean,
          std: Math.sqrt(variance),
          rms: Math.sqrt(sumSq / validCount),
          peakToPeak: max - min,
        });
      }
    }

    return stats;
  }

  /**
   * Peak-preserving min/max bucket downsampling for fast rendering & MCP inspection.
   */
  downsample(maxPoints = 600, windowDurationMs?: number): DownsampledSeries {
    const numCh = this.channels.length;
    if (this.count === 0 || numCh === 0) {
      return { timestamps: new Float64Array(0), channels: [] };
    }

    let startLogical = 0;
    if (windowDurationMs && windowDurationMs > 0) {
      const latestTs = this.getTimestampAt(this.count - 1);
      startLogical = this.lowerBoundTimestamp(latestTs - windowDurationMs);
    }

    const sliceLen = this.count - startLogical;
    if (sliceLen <= maxPoints) {
      const tsOut = new Float64Array(sliceLen);
      const chOut = Array.from({ length: numCh }, () => new Float32Array(sliceLen));
      for (let i = 0; i < sliceLen; i++) {
        const phys = this.physicalIndex(startLogical + i);
        tsOut[i] = this.timestamps[phys];
        for (let ch = 0; ch < numCh; ch++) {
          chOut[ch][i] = this.channels[ch][phys];
        }
      }
      return { timestamps: tsOut, channels: chOut };
    }

    // Use min-max pairs per bucket on primary channel (or uniform stride if maxPoints is very small)
    const buckets = Math.max(2, Math.floor(maxPoints / 2));
    const selectedIndices: number[] = [startLogical];
    const primaryCol = this.channels[0];

    for (let b = 0; b < buckets; b++) {
      const bStart = startLogical + Math.floor((b * sliceLen) / buckets);
      const bEnd = Math.min(this.count, startLogical + Math.floor(((b + 1) * sliceLen) / buckets));
      if (bStart >= bEnd) continue;

      let minVal = Number.POSITIVE_INFINITY;
      let maxVal = Number.NEGATIVE_INFINITY;
      let minIdx = bStart;
      let maxIdx = bStart;

      for (let i = bStart; i < bEnd; i++) {
        const v = primaryCol[this.physicalIndex(i)];
        if (!Number.isFinite(v)) continue;
        if (v < minVal) {
          minVal = v;
          minIdx = i;
        }
        if (v > maxVal) {
          maxVal = v;
          maxIdx = i;
        }
      }

      const first = Math.min(minIdx, maxIdx);
      const second = Math.max(minIdx, maxIdx);
      if (selectedIndices[selectedIndices.length - 1] !== first) {
        selectedIndices.push(first);
      }
      if (second !== first && selectedIndices[selectedIndices.length - 1] !== second) {
        selectedIndices.push(second);
      }
    }

    const lastIdx = this.count - 1;
    if (selectedIndices[selectedIndices.length - 1] !== lastIdx) {
      selectedIndices.push(lastIdx);
    }

    const outLen = selectedIndices.length;
    const tsOut = new Float64Array(outLen);
    const chOut = Array.from({ length: numCh }, () => new Float32Array(outLen));
    for (let i = 0; i < outLen; i++) {
      const phys = this.physicalIndex(selectedIndices[i]);
      tsOut[i] = this.timestamps[phys];
      for (let ch = 0; ch < numCh; ch++) {
        chOut[ch][i] = this.channels[ch][phys];
      }
    }
    return { timestamps: tsOut, channels: chOut };
  }

  /**
   * Builds CSV as chunked Blob parts without creating a single giant V8 string.
   */
  buildCsvBlob(channelNames: string[] = []): Blob {
    const numCh = this.channels.length;
    const sanitizedHeaders = Array.from({ length: numCh }, (_, i) => {
      const raw = channelNames[i] || `Channel_${i + 1}`;
      return raw.replace(/["',\r\n]/g, '_');
    });

    const parts: BlobPart[] = [`Timestamp_s,${sanitizedHeaders.join(',')}\n`];
    const CHUNK_ROWS = 4096;
    let lines: string[] = [];

    for (let i = 0; i < this.count; i++) {
      const phys = this.physicalIndex(i);
      let hasAnyFinite = false;
      for (let ch = 0; ch < numCh; ch++) {
        if (Number.isFinite(this.channels[ch][phys])) {
          hasAnyFinite = true;
          break;
        }
      }
      // Skip segment-break NaN marker rows in exported CSV
      if (!hasAnyFinite) continue;

      const row = new Array<string>(numCh + 1);
      row[0] = (this.timestamps[phys] / 1000).toFixed(6);
      for (let ch = 0; ch < numCh; ch++) {
        const val = this.channels[ch][phys];
        row[ch + 1] = Number.isFinite(val) ? val.toFixed(6) : '';
      }
      lines.push(row.join(','));
      if (lines.length >= CHUNK_ROWS) {
        parts.push(lines.join('\n') + '\n');
        lines = [];
      }
    }
    if (lines.length > 0) {
      parts.push(lines.join('\n') + '\n');
    }

    return new Blob(parts, { type: 'text/csv;charset=utf-8;' });
  }

  private physicalIndex(logicalIndex: number): number {
    if (logicalIndex < 0 || logicalIndex >= this.count) {
      throw new RangeError(`Logical index ${logicalIndex} out of range [0, ${this.count})`);
    }
    const start = this.count === this.capacity ? this.head : 0;
    return (start + logicalIndex) % this.capacity;
  }

  private lowerBoundTimestamp(targetMs: number): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timestamps[this.physicalIndex(mid)] < targetMs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
