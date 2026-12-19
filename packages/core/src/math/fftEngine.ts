import type { ColumnarRingBuffer } from '../buffer/ColumnarRingBuffer';

export type TimestampUnit = 'us' | 'ms' | 's';

export type FftWindowType = 'hann' | 'hamming' | 'blackman' | 'flattop' | 'rect';

export type FftScale = 'linear' | 'db';

export type FftTimeSource = 'browser' | 'channel';

export type FftResamplerType = 'linear' | 'lagrange6';

export interface FftPeak {
  frequencyHz: number;
  /** Amplitude in the requested scale (linear or dB). */
  amplitude: number;
  linearAmplitude: number;
  dbAmplitude: number;
  binIndex: number;
}

export interface FftComputeOptions {
  timeSource: FftTimeSource;
  /** 0-based channel index when timeSource === 'channel'. */
  timeChannelIndex?: number;
  /** Unit of the channel timestamp axis (ignored when timeSource === 'browser', which is always ms). */
  timestampUnit?: TimestampUnit;
  /** 0-based signal column indices (supports both physical and virtual columns). */
  targetChannels: number[];
  windowType?: FftWindowType;
  scale?: FftScale;
  removeDc?: boolean;
  /** Optional explicit power-of-two FFT size. */
  fftSize?: number;
  unwrapTimestamps?: boolean;
  /** Truncate to latest contiguous segment if dt > maxGapFactor * dtMedian (default 50). */
  maxGapFactor?: number;
  channelNames?: string[];
  /** Use Float64 high-precision column bypass if enabled on the buffer (default true). */
  useHighPrecisionTime?: boolean;
  /**
   * O(N) two-pointer uniform-grid resampling kernel.
   * Default 'lagrange6' eliminates the sinc^2 roll-off of 2-point linear interpolation on jittered high-frequency tones.
   */
  resampler?: FftResamplerType;
}

export interface FftSeriesResult {
  channelIndex: number;
  name: string;
  magnitudes: Float32Array;
  linearMagnitudes: Float32Array;
  peaks: FftPeak[];
  dcOffset: number;
  dominantFrequencyHz: number;
}

export interface FftComputeResult {
  frequencies: Float32Array;
  series: FftSeriesResult[];
  sampleRateHz: number;
  dtMedianSec: number;
  fftSize: number;
  inputSampleCount: number;
  resampledSampleCount: number;
  wrappedCount: number;
  gapTruncated: boolean;
  nonMonotonicWarning: boolean;
  negativeDeltaRatio: number;
  sampleRateWarning: boolean;
  warnings: string[];
  coherentGain: number;
}

const MIN_FFT_SIZE = 16;
const MAX_FFT_SIZE = 65536;
const DB_FLOOR_AMP = 1e-9;
const MIN_SAFE_SAMPLE_RATE_HZ = 0.1;
const MAX_SAFE_SAMPLE_RATE_HZ = 10_000_000;
const NON_MONOTONIC_RATIO_THRESHOLD = 0.2;

// Known hardware counter wrap moduli ordered by likelihood/size
const WRAP_MODULI: ReadonlyArray<number> = [
  65536,          // 2^16 (16-bit timer)
  1_000_000,      // 1e6 (1s in us)
  10_000_000,     // 1e7 (10s in us)
  100_000_000,    // 1e8
  1_000_000_000,  // 1e9
  4_294_967_296,  // 2^32 (32-bit timer)
  10_000_000_000, // 1e10
  1e12,           // 1e12
];

// Cosine-sum window coefficients: w[k] = sum_m a[m] * cos(2*pi*m*k / N)
const WINDOW_COEFFS: Readonly<Record<FftWindowType, ReadonlyArray<number>>> = {
  rect: [1],
  hann: [0.5, -0.5],
  hamming: [0.54, -0.46],
  blackman: [0.42, -0.5, 0.08],
  flattop: [0.21557895, -0.41663158, 0.277263158, -0.083578947, 0.006947368],
};

function unitScaleToSeconds(unit: TimestampUnit): number {
  switch (unit) {
    case 'us':
      return 1e-6;
    case 'ms':
      return 1e-3;
    case 's':
      return 1;
  }
}

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

function floorPowerOfTwo(n: number): number {
  let p = 1;
  while (p * 2 <= n) p *= 2;
  return p;
}

function computeMedianPositive(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return (sorted.length & 1) === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) return 1;
  const pix = Math.PI * x;
  return Math.sin(pix) / pix;
}

/**
 * Exact main-lobe amplitude attenuation W(delta) for cosine-sum windows at sub-bin offset `delta` in [-0.5, 0.5].
 * Used to eliminate scalloping loss on non-integer-cycle tones.
 */
function windowMainLobeGain(windowType: FftWindowType, delta: number): number {
  const a = WINDOW_COEFFS[windowType];
  let acc = a[0] * sinc(delta);
  for (let m = 1; m < a.length; m++) {
    const sign = (m & 1) === 1 ? -1 : 1;
    acc += a[m] * 0.5 * sign * (sinc(delta - m) + sinc(delta + m));
  }
  const gain = Math.abs(acc) / a[0];
  return gain > 0.1 ? gain : 1;
}

function buildWindow(type: FftWindowType, n: number): { coeffs: Float64Array; coherentGain: number } {
  const a = WINDOW_COEFFS[type];
  const coeffs = new Float64Array(n);
  const twoPiOverN = (2 * Math.PI) / n;
  let sum = 0;

  for (let k = 0; k < n; k++) {
    const phase = twoPiOverN * k;
    let w = a[0];
    for (let m = 1; m < a.length; m++) {
      w += a[m] * Math.cos(m * phase);
    }
    coeffs[k] = w;
    sum += w;
  }

  return { coeffs, coherentGain: sum / n };
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT.
 */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >>> 1;
    for (; j & bit; bit >>>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  // Butterfly stages
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >>> 1;
    const angleStep = (-2 * Math.PI) / size;
    const wStepRe = Math.cos(angleStep);
    const wStepIm = Math.sin(angleStep);

    for (let i = 0; i < n; i += size) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const evenIdx = i + j;
        const oddIdx = evenIdx + half;
        const oddRe = re[oddIdx];
        const oddIm = im[oddIdx];
        const tRe = wRe * oddRe - wIm * oddIm;
        const tIm = wRe * oddIm + wIm * oddRe;

        re[oddIdx] = re[evenIdx] - tRe;
        im[oddIdx] = im[evenIdx] - tIm;
        re[evenIdx] += tRe;
        im[evenIdx] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

function toDb(linearAmp: number): number {
  return 20 * Math.log10(Math.max(linearAmp, DB_FLOOR_AMP));
}

function detectWrapModulus(prevRaw: number, curRaw: number, posMedianRaw: number): number | null {
  for (let i = 0; i < WRAP_MODULI.length; i++) {
    const mod = WRAP_MODULI[i];
    if (prevRaw >= mod) continue;
    const candidateDt = mod - prevRaw + curRaw;
    if (candidateDt <= 0) continue;
    if (posMedianRaw > 0) {
      if (candidateDt <= 10 * posMedianRaw) {
        return mod;
      }
    } else if (prevRaw >= 0.5 * mod && curRaw <= 0.5 * mod) {
      return mod;
    }
  }
  return null;
}

/**
 * Estimates sub-bin frequency offset delta in [-0.5, 0.5] and recovers true peak amplitude
 * without scalloping loss for all 5 supported window functions.
 */
function refinePeak(
  linearMags: Float32Array,
  bin: number,
  windowType: FftWindowType
): { delta: number; amplitude: number } {
  const alpha = linearMags[bin - 1];
  const beta = linearMags[bin];
  const gamma = linearMags[bin + 1];

  let delta = 0;
  if (windowType === 'hann') {
    // Grandke exact 2-point estimator for Hann window
    if (gamma > alpha && beta + gamma > 0) {
      delta = (2 * gamma - beta) / (beta + gamma);
    } else if (alpha > gamma && beta + alpha > 0) {
      delta = -(2 * alpha - beta) / (beta + alpha);
    }
  } else if (windowType === 'rect') {
    // Exact 2-point Dirichlet estimator for rectangular window
    if (gamma > alpha && beta + gamma > 0) {
      delta = gamma / (beta + gamma);
    } else if (alpha > gamma && beta + alpha > 0) {
      delta = -alpha / (beta + alpha);
    }
  } else {
    // Log-domain 3-point parabolic interpolation (highly accurate for Gaussian-like main lobes)
    const la = Math.log(Math.max(alpha, DB_FLOOR_AMP));
    const lb = Math.log(Math.max(beta, DB_FLOOR_AMP));
    const lg = Math.log(Math.max(gamma, DB_FLOOR_AMP));
    const denom = la - 2 * lb + lg;
    if (Math.abs(denom) > 1e-12) {
      delta = (0.5 * (la - lg)) / denom;
    }
  }

  if (delta < -0.5) delta = -0.5;
  else if (delta > 0.5) delta = 0.5;

  const lobeGain = windowMainLobeGain(windowType, delta);
  const correctedAmp = windowType === 'flattop' ? beta : beta / lobeGain;

  return { delta, amplitude: Number.isFinite(correctedAmp) ? correctedAmp : beta };
}

function extractTopPeaks(
  linearMags: Float32Array,
  displayMags: Float32Array,
  freqStepHz: number,
  windowType: FftWindowType,
  maxPeaks = 3
): FftPeak[] {
  const half = linearMags.length - 1;
  if (half < 2) return [];

  const candidates: Array<{ bin: number; amp: number }> = [];
  for (let k = 1; k < half; k++) {
    const cur = linearMags[k];
    if (cur > linearMags[k - 1] && cur >= linearMags[k + 1] && cur > DB_FLOOR_AMP) {
      candidates.push({ bin: k, amp: cur });
    }
  }

  candidates.sort((a, b) => b.amp - a.amp);

  const peaks: FftPeak[] = [];
  for (let i = 0; i < candidates.length && peaks.length < maxPeaks; i++) {
    const c = candidates[i];
    // Suppress adjacent sidelobe duplicates inside the same main lobe
    let tooClose = false;
    for (let p = 0; p < peaks.length; p++) {
      if (Math.abs(peaks[p].binIndex - c.bin) < 2) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    const { delta, amplitude: linearAmp } = refinePeak(linearMags, c.bin, windowType);
    const refinedFreqHz = Math.max(0, (c.bin + delta) * freqStepHz);

    peaks.push({
      frequencyHz: refinedFreqHz,
      amplitude: displayMags[c.bin],
      linearAmplitude: linearAmp,
      dbAmplitude: toDb(linearAmp),
      binIndex: c.bin,
    });
  }

  return peaks;
}

function emptyResult(warnings: string[], overrides?: Partial<FftComputeResult>): FftComputeResult {
  return {
    frequencies: new Float32Array(0),
    series: [],
    sampleRateHz: 0,
    dtMedianSec: 0,
    fftSize: 0,
    inputSampleCount: 0,
    resampledSampleCount: 0,
    wrappedCount: 0,
    gapTruncated: false,
    nonMonotonicWarning: false,
    negativeDeltaRatio: 0,
    sampleRateWarning: false,
    warnings,
    coherentGain: 1,
    ...overrides,
  };
}

/**
 * Computes single-sided FFT spectra from a ColumnarRingBuffer with:
 * - Optional Float64 high-precision channel time axis
 * - Hardware counter wrap-around unwrapping (2^16, 2^32, 10^k) & reset splicing
 * - Extreme gap truncation (dt > maxGapFactor * dtMedian)
 * - Non-monotonic & abnormal sample rate warnings
 * - O(N) two-pointer uniform-grid resampling ('lagrange6' default or 'linear')
 * - DC removal, 5 window functions with exact coherent-gain & scalloping-loss compensation
 * - Linear/dB scaling and Top-3 refined peaks
 */
export function computeFft(buffer: ColumnarRingBuffer, options: FftComputeOptions): FftComputeResult {
  const {
    timeSource,
    timeChannelIndex = 0,
    timestampUnit = 'us',
    targetChannels,
    windowType = 'hann',
    scale = 'linear',
    removeDc = true,
    fftSize: requestedFftSize,
    unwrapTimestamps = true,
    maxGapFactor = 50,
    channelNames = [],
    useHighPrecisionTime = true,
    resampler = 'lagrange6',
  } = options;

  const warnings: string[] = [];
  const totalRows = buffer.length;
  if (totalRows < MIN_FFT_SIZE || targetChannels.length === 0) {
    warnings.push(
      `有效采样点不足（至少需要 ${MIN_FFT_SIZE} 点） / Not enough samples for FFT (need at least ${MIN_FFT_SIZE})`
    );
    return emptyResult(warnings, { inputSampleCount: totalRows });
  }

  // Filter valid rows where time is finite and at least one target channel is finite
  const rawTimes: number[] = [];
  const rawSignals: number[][] = targetChannels.map(() => []);
  const unitToSec = timeSource === 'browser' ? 1e-3 : unitScaleToSeconds(timestampUnit);

  for (let i = 0; i < totalRows; i++) {
    const t =
      timeSource === 'browser'
        ? buffer.getTimestampAt(i)
        : useHighPrecisionTime
          ? buffer.getHighPrecValueAt(timeChannelIndex, i)
          : buffer.getChannelValueAt(timeChannelIndex, i);
    if (!Number.isFinite(t)) continue;

    let anyFinite = false;
    for (let s = 0; s < targetChannels.length; s++) {
      const v = buffer.getChannelValueAt(targetChannels[s], i);
      if (Number.isFinite(v)) {
        anyFinite = true;
        break;
      }
    }
    if (!anyFinite) continue;

    rawTimes.push(t);
    for (let s = 0; s < targetChannels.length; s++) {
      rawSignals[s].push(buffer.getChannelValueAt(targetChannels[s], i));
    }
  }

  const nRaw = rawTimes.length;
  if (nRaw < MIN_FFT_SIZE) {
    warnings.push(`有效非 NaN 采样点不足 (${nRaw} < ${MIN_FFT_SIZE}) / Insufficient valid samples`);
    return emptyResult(warnings, { inputSampleCount: nRaw });
  }

  // Compute raw deltas to detect non-monotonicity and reference positive dt
  let negCount = 0;
  const posRawDeltas: number[] = [];
  for (let i = 1; i < nRaw; i++) {
    const d = rawTimes[i] - rawTimes[i - 1];
    if (d < 0) negCount++;
    else if (d > 0) posRawDeltas.push(d);
  }
  const negativeDeltaRatio = negCount / (nRaw - 1);
  const posMedianRaw = computeMedianPositive(posRawDeltas);
  const nonMonotonicWarning = negativeDeltaRatio > NON_MONOTONIC_RATIO_THRESHOLD;
  if (nonMonotonicWarning) {
    warnings.push(
      `检测到时间轴非单调（负差分占比 ${(negativeDeltaRatio * 100).toFixed(1)}% > 20%），可能误选了信号通道作为时间轴 / Non-monotonic time axis detected`
    );
  }

  // Unwrap hardware counter wraps or splice resets (skipped when axis is clearly non-monotonic)
  const unwrappedTimesSec = new Float64Array(nRaw);
  let offsetRaw = 0;
  let wrappedCount = 0;
  unwrappedTimesSec[0] = rawTimes[0] * unitToSec;

  for (let i = 1; i < nRaw; i++) {
    const prevRaw = rawTimes[i - 1];
    const curRaw = rawTimes[i];
    if (unwrapTimestamps && !nonMonotonicWarning && curRaw < prevRaw) {
      const mod = detectWrapModulus(prevRaw, curRaw, posMedianRaw);
      if (mod !== null) {
        offsetRaw += mod;
      } else {
        const step = posMedianRaw > 0 ? posMedianRaw : 1;
        offsetRaw += prevRaw + step - curRaw;
      }
      wrappedCount++;
    }
    unwrappedTimesSec[i] = (curRaw + offsetRaw) * unitToSec;
  }

  // Compute dt median in seconds & check extreme gap truncation
  const posDtSec: number[] = [];
  for (let i = 1; i < nRaw; i++) {
    const dt = unwrappedTimesSec[i] - unwrappedTimesSec[i - 1];
    if (dt > 0) posDtSec.push(dt);
  }
  const dtMedianSec = computeMedianPositive(posDtSec);

  let segStart = 0;
  let gapTruncated = false;
  if (dtMedianSec > 0 && maxGapFactor > 0) {
    const gapLimit = maxGapFactor * dtMedianSec;
    for (let i = 1; i < nRaw; i++) {
      if (unwrappedTimesSec[i] - unwrappedTimesSec[i - 1] > gapLimit) {
        segStart = i;
        gapTruncated = true;
      }
    }
  }
  if (gapTruncated) {
    warnings.push(
      `检测到极端断流空洞（dt > ${maxGapFactor} * dtMedian），已自动截断并仅保留最新一段连续数据 / Gap detected; truncated to latest contiguous segment`
    );
  }

  const segLen = nRaw - segStart;
  if (segLen < MIN_FFT_SIZE) {
    warnings.push(
      `截断后连续数据点不足 (${segLen} < ${MIN_FFT_SIZE}) / Segment after gap truncation is too short`
    );
    return emptyResult(warnings, {
      inputSampleCount: segLen,
      wrappedCount,
      gapTruncated,
      nonMonotonicWarning,
      negativeDeltaRatio,
      dtMedianSec,
    });
  }

  // Recompute median dt on the retained contiguous segment
  const segPosDt: number[] = [];
  for (let i = segStart + 1; i < nRaw; i++) {
    const dt = unwrappedTimesSec[i] - unwrappedTimesSec[i - 1];
    if (dt > 0) segPosDt.push(dt);
  }
  const segDtMedian = computeMedianPositive(segPosDt);
  const rawSampleRateHz = segDtMedian > 0 ? 1 / segDtMedian : 0;
  const sampleRateWarning =
    !Number.isFinite(rawSampleRateHz) ||
    rawSampleRateHz < MIN_SAFE_SAMPLE_RATE_HZ ||
    rawSampleRateHz > MAX_SAFE_SAMPLE_RATE_HZ;
  if (sampleRateWarning) {
    warnings.push(
      `采样率异常 (${rawSampleRateHz.toExponential(2)} Hz)，请检查时间戳单位设置 / Abnormal sample rate`
    );
  }

  if (segDtMedian <= 0) {
    return emptyResult(warnings, {
      inputSampleCount: segLen,
      wrappedCount,
      gapTruncated,
      nonMonotonicWarning,
      negativeDeltaRatio,
      sampleRateWarning: true,
    });
  }

  const tStart = unwrappedTimesSec[segStart];
  const tEnd = unwrappedTimesSec[nRaw - 1];
  const duration = tEnd - tStart;
  const estUniformCount = Math.max(segLen, Math.floor(duration / segDtMedian) + 1);

  let fftSize: number;
  if (requestedFftSize !== undefined && requestedFftSize >= MIN_FFT_SIZE) {
    fftSize = Math.min(
      MAX_FFT_SIZE,
      isPowerOfTwo(requestedFftSize) ? requestedFftSize : floorPowerOfTwo(requestedFftSize)
    );
  } else {
    fftSize = Math.min(MAX_FFT_SIZE, floorPowerOfTwo(Math.min(estUniformCount, segLen)));
  }

  if (fftSize < MIN_FFT_SIZE) {
    warnings.push(`FFT 长度不足 (${fftSize} < ${MIN_FFT_SIZE}) / FFT size too small`);
    return emptyResult(warnings, {
      inputSampleCount: segLen,
      wrappedCount,
      gapTruncated,
      nonMonotonicWarning,
      negativeDeltaRatio,
      sampleRateWarning,
      dtMedianSec: segDtMedian,
      sampleRateHz: rawSampleRateHz,
    });
  }

  const maxUsableDt = duration > 0 ? duration / (fftSize - 1) : segDtMedian;
  const dtUniform =
    requestedFftSize !== undefined && requestedFftSize <= estUniformCount
      ? segDtMedian
      : Math.min(segDtMedian, maxUsableDt);
  const sampleRateHz = dtUniform > 0 ? 1 / dtUniform : rawSampleRateHz;

  const { coeffs: winCoeffs, coherentGain } = buildWindow(windowType, fftSize);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const half = fftSize >>> 1;
  const freqStepHz = sampleRateHz / fftSize;

  const frequencies = new Float32Array(half + 1);
  for (let k = 0; k <= half; k++) {
    frequencies[k] = k * freqStepHz;
  }

  // O(N) two-pointer kernel weight precomputation shared across all target channels
  const useLagrange6 = resampler === 'lagrange6' && !nonMonotonicWarning && segLen >= 6;
  const ORDER = useLagrange6 ? 6 : 2;
  const baseIndices = new Int32Array(fftSize);
  const weights = new Float64Array(fftSize * ORDER);
  const lastIdx = nRaw - 1;
  let ptr = segStart;

  for (let i = 0; i < fftSize; i++) {
    const tTarget = tStart + i * dtUniform;
    while (ptr < lastIdx - 1 && unwrappedTimesSec[ptr + 1] < tTarget) {
      ptr++;
    }

    if (ORDER === 6) {
      const i0 = Math.max(segStart, Math.min(nRaw - 6, ptr - 2));
      baseIndices[i] = i0;
      const wBase = i * 6;
      let valid = true;
      for (let a = 0; a < 6; a++) {
        const xa = unwrappedTimesSec[i0 + a];
        let num = 1;
        let den = 1;
        for (let b = 0; b < 6; b++) {
          if (a === b) continue;
          const xb = unwrappedTimesSec[i0 + b];
          num *= tTarget - xb;
          den *= xa - xb;
        }
        if (Math.abs(den) < 1e-24 || !Number.isFinite(num / den)) {
          valid = false;
          break;
        }
        weights[wBase + a] = num / den;
      }
      if (!valid) {
        // Fallback to safe linear interpolation for duplicate timestamps
        const rIdx = Math.min(lastIdx, ptr + 1);
        const span = unwrappedTimesSec[rIdx] - unwrappedTimesSec[ptr];
        const alpha = span > 0 ? Math.max(0, Math.min(1, (tTarget - unwrappedTimesSec[ptr]) / span)) : 0;
        baseIndices[i] = ptr;
        weights[wBase] = 1 - alpha;
        weights[wBase + 1] = alpha;
        weights[wBase + 2] = 0;
        weights[wBase + 3] = 0;
        weights[wBase + 4] = 0;
        weights[wBase + 5] = 0;
      }
    } else {
      const rIdx = Math.min(lastIdx, ptr + 1);
      const span = unwrappedTimesSec[rIdx] - unwrappedTimesSec[ptr];
      const alpha = span > 0 ? Math.max(0, Math.min(1, (tTarget - unwrappedTimesSec[ptr]) / span)) : 0;
      baseIndices[i] = ptr;
      const wBase = i * 2;
      weights[wBase] = 1 - alpha;
      weights[wBase + 1] = alpha;
    }
  }

  const series: FftSeriesResult[] = [];
  const normBase = fftSize * coherentGain;

  for (let s = 0; s < targetChannels.length; s++) {
    const chIdx = targetChannels[s];
    const sig = rawSignals[s];

    let sum = 0;
    let lastFinite = 0;
    for (let i = 0; i < fftSize; i++) {
      const i0 = baseIndices[i];
      const wBase = i * ORDER;
      let val = 0;
      let anyMissing = false;

      for (let a = 0; a < ORDER; a++) {
        const w = weights[wBase + a];
        if (w === 0) continue;
        const sample = sig[i0 + a];
        if (!Number.isFinite(sample)) {
          anyMissing = true;
          break;
        }
        val += sample * w;
      }

      if (anyMissing) {
        const v0 = sig[i0];
        if (Number.isFinite(v0)) {
          val = v0;
          lastFinite = v0;
        } else {
          val = lastFinite;
        }
      } else {
        lastFinite = val;
      }
      re[i] = val;
      sum += val;
    }

    const dcOffset = sum / fftSize;
    for (let i = 0; i < fftSize; i++) {
      re[i] = (removeDc ? re[i] - dcOffset : re[i]) * winCoeffs[i];
      im[i] = 0;
    }

    fftRadix2(re, im);

    const linearMagnitudes = new Float32Array(half + 1);
    const magnitudes = new Float32Array(half + 1);
    for (let k = 0; k <= half; k++) {
      const mag = Math.hypot(re[k], im[k]);
      const singleSided = k === 0 || k === half ? mag / normBase : (2 * mag) / normBase;
      linearMagnitudes[k] = singleSided;
      magnitudes[k] = scale === 'db' ? toDb(singleSided) : singleSided;
    }

    const peaks = extractTopPeaks(linearMagnitudes, magnitudes, freqStepHz, windowType, 3);
    series.push({
      channelIndex: chIdx,
      name: channelNames[chIdx] || `CH${chIdx + 1}`,
      magnitudes,
      linearMagnitudes,
      peaks,
      dcOffset,
      dominantFrequencyHz: peaks.length > 0 ? peaks[0].frequencyHz : 0,
    });
  }

  return {
    frequencies,
    series,
    sampleRateHz,
    dtMedianSec: segDtMedian,
    fftSize,
    inputSampleCount: segLen,
    resampledSampleCount: fftSize,
    wrappedCount,
    gapTruncated,
    nonMonotonicWarning,
    negativeDeltaRatio,
    sampleRateWarning,
    warnings,
    coherentGain,
  };
}
