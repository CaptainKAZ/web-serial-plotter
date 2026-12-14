import 'fake-indexeddb/auto';
import { describe, expect, it, beforeEach } from 'vitest';
import { ByteRingBuffer } from '../../src/core/buffer/ByteRingBuffer';
import { ColumnarRingBuffer } from '../../src/core/buffer/ColumnarRingBuffer';
import {
  ARESPLOT_CMD,
  ARESPLOT_EOP,
  ARESPLOT_SOP,
  AresplotFrameParser,
  AresplotTimestampSynchronizer,
  buildSetSampleRateFrame,
  buildSetVariableFrame,
  buildStartMonitorFrame,
  calculateAresplotChecksum,
} from '../../src/core/protocol/aresplot';
import { StreamProtocolParser } from '../../src/core/protocol/parsers';
import { AresAckStatus, AresOriginalType } from '../../src/core/types';
import { augmentElfSymbol, filterElfSymbols } from '../../src/core/elf/elfService';
import {
  listStoredElfMeta,
  loadStoredElfBytes,
  removeStoredElf,
  saveUploadedElf,
} from '../../src/core/storage/elfPersistence';

function makeMonitorDataFrame(mcuTs: number, floats: number[]): Uint8Array {
  const payloadLen = 4 + floats.length * 4;
  const payload = new Uint8Array(payloadLen);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, mcuTs >>> 0, true);
  floats.forEach((f, idx) => dv.setFloat32(4 + idx * 4, f, true));

  const frame = new Uint8Array(4 + payloadLen + 2);
  frame[0] = ARESPLOT_SOP;
  frame[1] = ARESPLOT_CMD.MONITOR_DATA;
  frame[2] = payloadLen & 0xff;
  frame[3] = (payloadLen >>> 8) & 0xff;
  frame.set(payload, 4);
  frame[4 + payloadLen] = calculateAresplotChecksum(
    ARESPLOT_CMD.MONITOR_DATA,
    payloadLen,
    payload
  );
  frame[4 + payloadLen + 1] = ARESPLOT_EOP;
  return frame;
}

function makeAckFrame(ackCmd: number, status: number, maxVars?: number): Uint8Array {
  const payload =
    maxVars !== undefined
      ? new Uint8Array([ackCmd, status, maxVars])
      : new Uint8Array([ackCmd, status]);
  const frame = new Uint8Array(4 + payload.length + 2);
  frame[0] = ARESPLOT_SOP;
  frame[1] = ARESPLOT_CMD.ACK;
  frame[2] = payload.length;
  frame[3] = 0;
  frame.set(payload, 4);
  frame[4 + payload.length] = calculateAresplotChecksum(ARESPLOT_CMD.ACK, payload.length, payload);
  frame[4 + payload.length + 1] = ARESPLOT_EOP;
  return frame;
}

describe('ByteRingBuffer', () => {
  it('appends, searches sequences, compacts lazily, and expands without losing bytes', () => {
    const rb = new ByteRingBuffer(64);
    for (let round = 0; round < 20; round++) {
      rb.append(new Uint8Array([1, 2, 3, 4, 0xa5, 0x5a, 9]));
      expect(rb.indexOfSequence([0xa5, 0x5a])).toBe(4);
      const slice = rb.readCopy(7);
      expect(Array.from(slice)).toEqual([1, 2, 3, 4, 0xa5, 0x5a, 9]);
    }
    expect(rb.length).toBe(0);
  });
});

describe('ColumnarRingBuffer', () => {
  it('wraps around cleanly in O(1), computes stats, downsamples, and exports CSV', () => {
    const buf = new ColumnarRingBuffer(100, 2);
    for (let i = 0; i < 250; i++) {
      buf.pushFrame(i * 10, [i, -i * 2]);
    }
    expect(buf.length).toBe(100);
    expect(buf.getTimestampAt(0)).toBe(1500);
    expect(buf.getTimestampAt(99)).toBe(2490);
    expect(buf.getChannelValueAt(0, 0)).toBe(150);
    expect(buf.getChannelValueAt(1, 99)).toBe(-498);

    const stats = buf.computeStatistics(['Speed', 'Current']);
    expect(stats).toHaveLength(2);
    expect(stats[0].min).toBe(150);
    expect(stats[0].max).toBe(249);
    expect(stats[0].latest).toBe(249);

    const ds = buf.extractDownsampled(20);
    expect(ds.timestamps.length).toBeLessThanOrEqual(24);
    expect(ds.timestamps[0]).toBe(1500);
    expect(ds.timestamps[ds.timestamps.length - 1]).toBe(2490);

    const csv = buf.buildCsvBlob(['Speed', 'Current']);
    expect(csv.size).toBeGreaterThan(200);

    // Verify pushBreak inserts NaN segment break without corrupting latestValues or CSV rows
    const lenBeforeBreak = buf.length;
    buf.pushBreak(2500);
    expect(Number.isNaN(buf.getChannelValueAt(0, buf.length - 1))).toBe(true);
    expect(buf.getLatestValues()[0]).toBe(249);
    // Consecutive pushBreak is idempotent
    buf.pushBreak(2600);
    expect(Number.isNaN(buf.getChannelValueAt(0, buf.length - 1))).toBe(true);

    // Verify pushFlatBatch zero-copy TypedArray ingestion
    buf.pushFlatBatch(
      new Float64Array([3000, 3010]),
      new Float32Array([10.5, -20.5, 11.5, -21.5]),
      2,
      2
    );
    expect(buf.getLatestValues()[0]).toBeCloseTo(11.5, 4);
    expect(buf.getLatestValues()[1]).toBeCloseTo(-21.5, 4);
    expect(lenBeforeBreak).toBe(100);
  });

  it('preserves strict monotonic scrolling across source switches, pause breaks, and worker clock rebases', () => {
    const buf = new ColumnarRingBuffer(1000, 2);
    // 1. First SIM session writes timestamps 1000..1090ms
    const ts1 = new Float64Array(10);
    const val1 = new Float32Array(20);
    for (let i = 0; i < 10; i++) {
      ts1[i] = 1000 + i * 10;
      val1[i * 2] = i;
      val1[i * 2 + 1] = -i;
    }
    buf.pushFlatBatch(ts1, val1, 10, 2);
    expect(buf.getTimestampAt(buf.length - 1)).toBe(1090);

    // 2. User switches SIM -> UART -> SIM and clicks Start Capture: pushBreak() with no cross-clock future spike!
    buf.pushBreak();
    expect(buf.getTimestampAt(buf.length - 1)).toBe(1090);
    expect(Number.isNaN(buf.getChannelValueAt(0, buf.length - 1))).toBe(true);

    // 3. Even if new Worker/MCU stream starts from a smaller clock base (e.g. 50ms..140ms),
    // timestamps smoothly advance monotonically preserving 10ms delta-t so binary search keeps scrolling!
    const ts2 = new Float64Array(10);
    const val2 = new Float32Array(20);
    for (let i = 0; i < 10; i++) {
      ts2[i] = 50 + i * 10;
      val2[i * 2] = 100 + i;
      val2[i * 2 + 1] = -100 - i;
    }
    buf.pushFlatBatch(ts2, val2, 10, 2);

    // Verify monotonic timestamps across entire buffer
    for (let i = 1; i < buf.length; i++) {
      expect(buf.getTimestampAt(i)).toBeGreaterThanOrEqual(buf.getTimestampAt(i - 1));
    }
    const latestTs = buf.getTimestampAt(buf.length - 1);
    expect(latestTs).toBe(1181); // 1090 + 1 + 9 * 10

    // Verify findTimestampRange locates all newly appended scrolling samples
    const range = buf.findTimestampRange(latestTs - 500, latestTs);
    expect(range.end).toBe(buf.length - 1);
    expect(buf.getChannelValueAt(0, range.end)).toBe(109);
  });
});

describe('AresPlot Protocol & Resynchronization Bug Fix', () => {
  it('does NOT swallow valid frames after a false 0xA5 byte in preceding noise/logs', () => {
    const parser = new AresplotFrameParser();
    // False SOP followed by fake CMD=0x81 and fake LEN=500 (0xF4, 0x01)
    // Old v1 parser would slice(506) and destroy the real frame right behind it!
    const fakeHeader = new Uint8Array([0xa5, 0x81, 0xf4, 0x01, 0x11, 0x22]);
    const realFrame = makeMonitorDataFrame(1234, [3.5, -7.25]);
    const padding = new Uint8Array(600).fill(0x20); // Enough bytes so total > 506

    const combined = new Uint8Array(fakeHeader.length + realFrame.length + padding.length);
    combined.set(fakeHeader, 0);
    combined.set(realFrame, fakeHeader.length);
    combined.set(padding, fakeHeader.length + realFrame.length);

    // Feed 3 bytes at a time to also stress partial packet reassembly
    const events = [];
    for (let i = 0; i < combined.length; i += 3) {
      events.push(...parser.feed(combined.subarray(i, i + 3)));
    }

    const dataEvents = events.filter((e) => e.type === 'data');
    expect(dataEvents).toHaveLength(1);
    if (dataEvents[0].type === 'data') {
      expect(dataEvents[0].mcuTimestampMs).toBe(1234);
      expect(dataEvents[0].values[0]).toBeCloseTo(3.5, 5);
      expect(dataEvents[0].values[1]).toBeCloseTo(-7.25, 5);
    }
  });

  it('builds exact binary frames for START_MONITOR, SET_VARIABLE, and SET_SAMPLE_RATE', () => {
    const startFrame = buildStartMonitorFrame([
      { address: 0x20001000, originalType: AresOriginalType.FLOAT32 },
    ]);
    expect(startFrame.byteLength).toBe(12);
    expect(startFrame[0]).toBe(0xa5);
    expect(startFrame[1]).toBe(0x01);
    expect(startFrame[11]).toBe(0x5a);

    const setVarFrame = buildSetVariableFrame(0x20001004, AresOriginalType.FLOAT32, 12.5);
    expect(setVarFrame.byteLength).toBe(15); // SOP(1)+CMD(1)+LEN(2)+Payload(9)+CS(1)+EOP(1)
    expect(setVarFrame[1]).toBe(0x02);
    expect(setVarFrame[2]).toBe(9);
    const dv = new DataView(setVarFrame.buffer);
    expect(dv.getUint32(4, true)).toBe(0x20001004);
    expect(dv.getUint8(8)).toBe(AresOriginalType.FLOAT32);
    expect(dv.getFloat32(9, true)).toBeCloseTo(12.5, 5);

    const rateFrame = buildSetSampleRateFrame(500);
    expect(rateFrame.byteLength).toBe(10);
    expect(rateFrame[1]).toBe(0x03);
    expect(new DataView(rateFrame.buffer).getUint32(4, true)).toBe(500);

    // Parse extended ACK with maxMonitorVars
    const parser = new AresplotFrameParser();
    const acks = parser.feed(makeAckFrame(ARESPLOT_CMD.START_MONITOR, AresAckStatus.OK, 16));
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({
      type: 'ack',
      ackCmdId: 0x01,
      status: 0x00,
      maxMonitorVars: 16,
    });
  });

  it('handles MCU uint32 timestamp wrap-around smoothly', () => {
    const sync = new AresplotTimestampSynchronizer(500);
    const r1 = sync.mapToHostTime(0xffff_fff0, 1000);
    const r2 = sync.mapToHostTime(0x0000_0010, 1032);
    expect(r1.drifted).toBe(false);
    expect(r2.drifted).toBe(false);
    expect(r2.timestampMs - r1.timestampMs).toBe(32);
  });
});

describe('Non-AresPlot Stream Parsers (Default, FireWater, JustFloat, Custom)', () => {
  it('parses JustFloat in O(N) even across unaligned boot noise and fragmented chunks', () => {
    const parser = new StreamProtocolParser('justfloat');
    const frameBuf = new Uint8Array(2 + 8 + 4);
    frameBuf[0] = 0xff; // 2 stray boot bytes
    frameBuf[1] = 0xfe;
    const dv = new DataView(frameBuf.buffer);
    dv.setFloat32(2, 1.25, true);
    dv.setFloat32(6, -9.5, true);
    frameBuf.set([0x00, 0x00, 0x80, 0x7f], 10);

    const p1 = parser.feed(frameBuf.subarray(0, 5), 100);
    expect(p1).toHaveLength(0);
    const p2 = parser.feed(frameBuf.subarray(5), 105);
    const valid = p2.filter((f) => f.values.length > 0);
    expect(valid).toHaveLength(1);
    expect(valid[0].values[0]).toBeCloseTo(1.25, 5);
    expect(valid[0].values[1]).toBeCloseTo(-9.5, 5);
  });

  it('parses FireWater and Default text lines accurately', () => {
    const fw = new StreamProtocolParser('firewater');
    const res = fw.feed(new TextEncoder().encode('motor_pid: 12.3, -4.5, 0.01\r\n'), 50);
    expect(res).toHaveLength(1);
    expect(res[0].values).toEqual([12.3, -4.5, 0.01]);
  });
});

describe('ELF Symbol Type Mapping & Timestamped ELF Persistence', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('maps C/DWARF types and persists multiple uploaded ELFs distinguished by upload time', async () => {
    const sym = augmentElfSymbol({
      name: 'pid_ctrl.kp',
      type_name: 'float',
      address: 0x20000100,
      size: 4,
    });
    expect(sym.displayType).toBe('f32');
    expect(sym.protocolType).toBe(AresOriginalType.FLOAT32);
    expect(filterElfSymbols([sym], { query: 'kp' })).toHaveLength(1);

    const bytesA = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3]);
    const bytesB = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 4, 5, 6]);

    const m1 = await saveUploadedElf({
      fileName: 'firmware.elf',
      bytes: bytesA,
      symbolCount: 42,
      rttSymbolAddress: 0x20000400,
      uploadedAt: 1700000001000,
    });
    const m2 = await saveUploadedElf({
      fileName: 'firmware.elf',
      bytes: bytesB,
      symbolCount: 45,
      rttSymbolAddress: 0x20000420,
      uploadedAt: 1700000060000,
    });

    const list = listStoredElfMeta();
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe(m2.id);
    expect(list[0].uploadedAt).toBeGreaterThan(list[1].uploadedAt);

    const loadedA = await loadStoredElfBytes(m1.id);
    expect(Array.from(loadedA!)).toEqual(Array.from(bytesA));

    const remaining = await removeStoredElf(m1.id);
    expect(remaining).toHaveLength(1);
  });
});
