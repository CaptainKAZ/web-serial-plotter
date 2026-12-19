import { describe, expect, it } from 'vitest';
import {
  ColumnarRingBuffer,
  VirtualChannelBatchCompiler,
  computeFft,
  type FftWindowType,
} from '../src/index';

// Deterministic PRNG (Mulberry32) so jitter tests are 100% reproducible
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('VirtualChannelBatchCompiler (zero-eval RPN engine)', () => {
  it('parses precedence, right-associative ^, unary +/-, constants, builtins, and aliases', () => {
    const res = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'Pow', expression: '2^3^2' },
        { id: 'v2', name: 'NegPow', expression: '-2^2 + 2^-3' },
        { id: 'v3', name: 'Mix', expression: '(CH1 + 2) * 3 - motor.iq / 2 + 10 % 4' },
        { id: 'v4', name: 'Funcs', expression: 'abs(-3) + sqrt(16) + round_none_check' },
        {
          id: 'v5',
          name: 'TrigMath',
          expression: 'sin(pi/2) + cos(0) + tan(0) + atan2(1, 1) + hypot(3, 4) + clamp(5, 0, 2) + log10(100) + exp(0) + min(9, 4, 7) + max(1, 8, 3)',
        },
        { id: 'v6', name: 'ConstE', expression: 'log10(e) + clamp(-1, 0, 10)' },
      ],
      {
        physicalChannelCount: 2,
        channelNames: ['vbus', 'motor.iq'],
      }
    );

    const row = [4, 6]; // ch1=4, ch2/motor.iq=6
    const get = (ch: number) => row[ch] ?? Number.NaN;
    const byId = new Map(res.channels.map((c) => [c.id, c]));

    expect(byId.get('v1')!.status).toBe('ready');
    expect(byId.get('v1')!.evaluate(get)).toBe(512);

    expect(byId.get('v2')!.status).toBe('ready');
    expect(byId.get('v2')!.evaluate(get)).toBeCloseTo(-4 + 0.125, 12);

    expect(byId.get('v3')!.status).toBe('ready');
    expect(byId.get('v3')!.evaluate(get)).toBeCloseTo((4 + 2) * 3 - 6 / 2 + 2, 12);

    expect(byId.get('v4')!.status).toBe('error');

    expect(byId.get('v5')!.status).toBe('ready');
    const expectedV5 =
      1 + 1 + 0 + Math.PI / 4 + 5 + 2 + 2 + 1 + 4 + 8;
    expect(byId.get('v5')!.evaluate(get)).toBeCloseTo(expectedV5, 12);

    expect(byId.get('v6')!.status).toBe('ready');
    expect(byId.get('v6')!.evaluate(get)).toBeCloseTo(Math.log10(Math.E), 12);
  });

  it('handles forward DAG dependencies and detects circular dependencies cleanly', () => {
    const dag = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'Top', expression: 'v2 + 10' },
        { id: 'v2', name: 'Mid', expression: 'ch1 * 2' },
      ],
      { physicalChannelCount: 1 }
    );

    expect(dag.hasCycle).toBe(false);
    expect(dag.errors).toHaveLength(0);
    expect(dag.executionOrder.map((c) => c.id)).toEqual(['v2', 'v1']);

    const buf = new ColumnarRingBuffer(64, 1);
    buf.pushFrame(0, [5]);
    buf.pushFrame(1, [7]);
    buf.recomputeVirtualColumns(dag.evaluators);

    // executionOrder is [v2 (col 1), v1 (col 2)]
    expect(buf.getChannelValueAt(1, 0)).toBe(10);
    expect(buf.getChannelValueAt(2, 0)).toBe(20);
    expect(buf.getChannelValueAt(1, 1)).toBe(14);
    expect(buf.getChannelValueAt(2, 1)).toBe(24);

    // Circular dependency (indirect and self)
    const cyc = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'A', expression: 'v2 + 1' },
        { id: 'v2', name: 'B', expression: 'v1 * 2' },
        { id: 'v3', name: 'Self', expression: 'v3 + 1' },
      ],
      { physicalChannelCount: 2 }
    );
    expect(cyc.hasCycle).toBe(true);
    expect(cyc.errors.length).toBe(3);
    for (const ch of cyc.channels) {
      expect(ch.status).toBe('error');
      expect(ch.error?.toLowerCase()).toContain('circular');
    }
  });

  it('protects against division by zero, negative sqrt, non-positive log10, and supports offline pending mode', () => {
    const safe = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'Div0', expression: 'ch1 / ch2' },
        { id: 'v2', name: 'Mod0', expression: 'ch1 % ch2' },
        { id: 'v3', name: 'NegSqrt', expression: 'sqrt(ch1 - 10)' },
        { id: 'v4', name: 'NegLog', expression: 'log10(ch2)' },
      ],
      { physicalChannelCount: 2 }
    );
    const get = (ch: number) => (ch === 0 ? 5 : 0);
    for (const c of safe.channels) {
      expect(Number.isNaN(c.evaluate(get))).toBe(true);
    }

    // Offline (0 physical channels)
    const offline = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'PendingCh', expression: '(ch1 + ch2) * 0.5' },
        { id: 'v2', name: 'ConstOk', expression: 'sin(pi / 2)' },
        { id: 'v3', name: 'BadSyntax', expression: '1 + * 2' },
        { id: 'v4', name: 'BadCycleA', expression: 'v5 + 1' },
        { id: 'v5', name: 'BadCycleB', expression: 'v4 + 1' },
      ],
      { physicalChannelCount: 0 }
    );
    const map = new Map(offline.channels.map((c) => [c.id, c]));
    expect(map.get('v1')!.status).toBe('pending');
    expect(map.get('v2')!.status).toBe('ready');
    expect(map.get('v2')!.evaluate(() => 0)).toBeCloseTo(1, 12);
    expect(map.get('v3')!.status).toBe('error');
    expect(map.get('v4')!.status).toBe('error');
    expect(map.get('v5')!.status).toBe('error');
    expect(offline.hasCycle).toBe(true);
    expect(offline.pendingCount).toBe(1);
  });

  it('recomputes 120,000 samples under 150ms (targeting < 30ms)', () => {
    const N = 120_000;
    const buf = new ColumnarRingBuffer(N, 3);
    const ts = new Float64Array(N);
    const vals = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      ts[i] = i;
      vals[i * 3] = Math.sin(i * 0.01);
      vals[i * 3 + 1] = Math.cos(i * 0.01);
      vals[i * 3 + 2] = 0.5;
    }
    buf.pushFlatBatch(ts, vals, N, 3);

    const compiled = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'Mag', expression: 'hypot(ch1, ch2)' },
        { id: 'v2', name: 'Mod', expression: '(ch1 - 0.6) * ch3' },
      ],
      { physicalChannelCount: 3 }
    );

    const t0 = performance.now();
    buf.recomputeVirtualColumns(compiled.evaluators);
    const elapsedMs = performance.now() - t0;

    console.log(`[bench] recomputeVirtualColumns(120k x 2 virtual) took ${elapsedMs.toFixed(2)} ms`);
    expect(elapsedMs).toBeLessThan(150);
    expect(buf.getChannelValueAt(3, 1234)).toBeCloseTo(1.0, 5);
    expect(buf.getChannelValueAt(4, 1234)).toBeCloseTo((Math.sin(12.34) - 0.6) * 0.5, 5);
  });
});

describe('FFT Engine', () => {
  it('measures exact 50 Hz unit sine amplitude within ±0.02 across all 5 window functions', () => {
    const fs = 1000;
    const N = 1024;
    const buf = new ColumnarRingBuffer(N, 1);
    for (let i = 0; i < N; i++) {
      const t = i / fs;
      buf.pushFrame(t * 1000, [Math.sin(2 * Math.PI * 50 * t)]);
    }

    const windows: FftWindowType[] = ['hann', 'hamming', 'blackman', 'flattop', 'rect'];
    for (const win of windows) {
      const res = computeFft(buf, {
        timeSource: 'browser',
        targetChannels: [0],
        windowType: win,
        scale: 'linear',
        removeDc: true,
        fftSize: N,
      });
      const peak = res.series[0].peaks[0];
      expect(peak.frequencyHz).toBeCloseTo(50.0, 0);
      expect(Math.abs(peak.linearAmplitude - 1.0)).toBeLessThan(0.02);
    }

    // Verify dB conversion matches 20 * log10(max(amp, 1e-9))
    const dbRes = computeFft(buf, {
      timeSource: 'browser',
      targetChannels: [0],
      windowType: 'hann',
      scale: 'db',
      removeDc: true,
      fftSize: N,
    });
    const linRes = computeFft(buf, {
      timeSource: 'browser',
      targetChannels: [0],
      windowType: 'hann',
      scale: 'linear',
      removeDc: true,
      fftSize: N,
    });
    for (let k = 0; k < dbRes.series[0].magnitudes.length; k++) {
      const expectedDb = 20 * Math.log10(Math.max(linRes.series[0].linearMagnitudes[k], 1e-9));
      expect(dbRes.series[0].magnitudes[k]).toBeCloseTo(expectedDb, 4);
    }
  });

  it('unwraps 2^16 and 10^7 us counter rollovers and truncates extreme pause gaps', () => {
    // Case A: 2^16 wrap in us
    const N = 1024;
    const buf16 = new ColumnarRingBuffer(N, 2);
    buf16.enableHighPrecisionColumn(0);
    let tUs = 60000;
    const dtUs = 1000; // 1 kHz
    for (let i = 0; i < N; i++) {
      const wrapped = tUs % 65536;
      const tSec = (i * dtUs) * 1e-6;
      buf16.pushFrame(i, [wrapped, Math.sin(2 * Math.PI * 50 * tSec)]);
      tUs += dtUs;
    }
    const res16 = computeFft(buf16, {
      timeSource: 'channel',
      timeChannelIndex: 0,
      timestampUnit: 'us',
      targetChannels: [1],
      windowType: 'hann',
      fftSize: N,
    });
    expect(res16.wrappedCount).toBeGreaterThanOrEqual(1);
    expect(res16.nonMonotonicWarning).toBe(false);
    expect(Math.abs(res16.series[0].peaks[0].frequencyHz - 50)).toBeLessThan(0.5);
    expect(Math.abs(res16.series[0].peaks[0].linearAmplitude - 1.0)).toBeLessThan(0.02);

    // Case B: 10^7 us wrap
    const buf1e7 = new ColumnarRingBuffer(N, 2);
    buf1e7.enableHighPrecisionColumn(0);
    tUs = 9_500_000;
    for (let i = 0; i < N; i++) {
      const wrapped = tUs % 10_000_000;
      const tSec = (i * dtUs) * 1e-6;
      buf1e7.pushFrame(i, [wrapped, Math.sin(2 * Math.PI * 80 * tSec)]);
      tUs += dtUs;
    }
    const res1e7 = computeFft(buf1e7, {
      timeSource: 'channel',
      timeChannelIndex: 0,
      timestampUnit: 'us',
      targetChannels: [1],
      windowType: 'hann',
      fftSize: N,
    });
    expect(res1e7.wrappedCount).toBeGreaterThanOrEqual(1);
    expect(Math.abs(res1e7.series[0].peaks[0].frequencyHz - 80)).toBeLessThan(0.5);
    expect(Math.abs(res1e7.series[0].peaks[0].linearAmplitude - 1.0)).toBeLessThan(0.02);

    // Case C: Extreme gap truncation (dt > 50 * dtMedian)
    const bufGap = new ColumnarRingBuffer(2048, 1);
    for (let i = 0; i < 200; i++) {
      bufGap.pushFrame(i, [Math.sin(2 * Math.PI * 20 * (i / 1000))]);
    }
    // 200 ms gap (200 * dtMedian)
    const gapBase = 400;
    for (let i = 0; i < 1024; i++) {
      bufGap.pushFrame(gapBase + i, [Math.sin(2 * Math.PI * 100 * (i / 1000))]);
    }
    const resGap = computeFft(bufGap, {
      timeSource: 'browser',
      targetChannels: [0],
      windowType: 'hann',
      fftSize: 1024,
    });
    expect(resGap.gapTruncated).toBe(true);
    expect(Math.abs(resGap.series[0].peaks[0].frequencyHz - 100)).toBeLessThan(0.5);
  });

  it('resamples ±35% jittered 1 kHz multi-tone and virtual modulation axis (ch2 - 0.6) * ch3', () => {
    const rng = mulberry32(42);
    const fs = 1000;
    const N = 2048;
    // ch0 = us timestamp, ch1 = 50Hz(1.0) + 180Hz(0.35), ch2 = 0.6 + sin(2π*50t), ch3 = 0.5*(sin(2π*180t) + sin(2π*50t))
    // virtual v1 = (ch3 - 0.6) * ch4 (1-based) -> DC(0.25), 100 Hz (0.25), 130 Hz (0.25), 230 Hz (0.25)
    const buf = new ColumnarRingBuffer(N, 4);
    buf.enableHighPrecisionColumn(0);
    let tSec = 0;
    for (let i = 0; i < N; i++) {
      const ch1 =
        1.0 * Math.sin(2 * Math.PI * 50 * tSec) +
        0.35 * Math.sin(2 * Math.PI * 180 * tSec);
      const ch2 = 0.6 + Math.sin(2 * Math.PI * 50 * tSec);
      const ch3 = 0.5 * Math.sin(2 * Math.PI * 180 * tSec) + 0.5 * Math.sin(2 * Math.PI * 50 * tSec);
      buf.pushFrame(tSec * 1000, [tSec * 1e6, ch1, ch2, ch3]);
      const jitter = 1 + (rng() * 0.7 - 0.35); // ±35%
      tSec += jitter / fs;
    }

    const compiled = VirtualChannelBatchCompiler.compile(
      [{ id: 'v1', name: 'Modulated', expression: '(ch3 - 0.6) * ch4' }],
      { physicalChannelCount: 4 }
    );
    buf.recomputeVirtualColumns(compiled.evaluators);

    const res = computeFft(buf, {
      timeSource: 'channel',
      timeChannelIndex: 0,
      timestampUnit: 'us',
      targetChannels: [1, 4],
      windowType: 'hann',
      scale: 'linear',
      removeDc: true,
    });

    const multiPeaks = res.series[0].peaks;
    const p50 = multiPeaks.find((p) => Math.abs(p.frequencyHz - 50) < 1.5);
    const p180 = multiPeaks.find((p) => Math.abs(p.frequencyHz - 180) < 1.5);

    expect(p50).toBeDefined();
    expect(p180).toBeDefined();
    console.log(
      `[fft-jitter] 50Hz: freq=${p50!.frequencyHz.toFixed(2)}Hz amp=${p50!.linearAmplitude.toFixed(4)} | 180Hz: freq=${p180!.frequencyHz.toFixed(2)}Hz amp=${p180!.linearAmplitude.toFixed(4)}`
    );
    expect(Math.abs(p50!.frequencyHz - 50.0)).toBeLessThan(0.5);
    expect(Math.abs(p180!.frequencyHz - 180.0)).toBeLessThan(1.0);
    // Check 50Hz amplitude error < 2%
    expect(Math.abs(p50!.linearAmplitude - 1.0)).toBeLessThan(0.02);
    // Log & assert 180Hz amplitude
    const err180 = Math.abs(p180!.linearAmplitude - 0.35) / 0.35;
    console.log(`[fft-jitter] 180Hz relative error = ${(err180 * 100).toFixed(2)}%`);
    expect(err180).toBeLessThan(0.02);

    // Virtual modulation axis should reveal 100 / 130 / 230 Hz peaks
    const modFreqs = res.series[1].peaks.map((p) => p.frequencyHz).sort((a, b) => a - b);
    console.log(`[fft-mod] peaks = ${modFreqs.map((f) => f.toFixed(2)).join(', ')} Hz`);
    expect(modFreqs.some((f) => Math.abs(f - 100) < 1.5)).toBe(true);
    expect(modFreqs.some((f) => Math.abs(f - 130) < 1.5)).toBe(true);
    expect(modFreqs.some((f) => Math.abs(f - 230) < 1.5)).toBe(true);
  });

  it('flags nonMonotonicWarning when a sine signal is selected as timestamp axis, and warns on abnormal sample rate', () => {
    const N = 512;
    const buf = new ColumnarRingBuffer(N, 2);
    for (let i = 0; i < N; i++) {
      const t = i / 1000;
      buf.pushFrame(i, [Math.sin(2 * Math.PI * 10 * t), Math.cos(2 * Math.PI * 10 * t)]);
    }
    const res = computeFft(buf, {
      timeSource: 'channel',
      timeChannelIndex: 0,
      timestampUnit: 's',
      targetChannels: [1],
    });
    expect(res.nonMonotonicWarning).toBe(true);
    expect(res.negativeDeltaRatio).toBeGreaterThan(0.2);

    // Abnormal sample rate: < 0.1 Hz (e.g., unit mistakenly set to 's' when steps are 100s)
    const slowBuf = new ColumnarRingBuffer(64, 2);
    slowBuf.enableHighPrecisionColumn(0);
    for (let i = 0; i < 64; i++) {
      slowBuf.pushFrame(i, [i * 100, Math.sin(i * 0.2)]);
    }
    const slowRes = computeFft(slowBuf, {
      timeSource: 'channel',
      timeChannelIndex: 0,
      timestampUnit: 's',
      targetChannels: [1],
    });
    expect(slowRes.sampleRateWarning).toBe(true);
  });
});
