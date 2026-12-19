import { describe, expect, it, vi } from 'vitest';
import {
  ColumnarRingBuffer,
  HostBridgeTransport,
  VirtualChannelBatchCompiler,
} from '../src/index';

describe('ColumnarRingBuffer V3', () => {
  it('shifts virtual columns right when physical channels expand from 3 to 4 and recomputes accurately', () => {
    const buf = new ColumnarRingBuffer(128, 3);
    const onLayout = vi.fn();
    buf.onVirtualLayoutChanged = onLayout;

    // Push 3-channel history
    buf.pushFrame(0, [1, 2, 3]);
    buf.pushFrame(1, [4, 5, 6]);
    buf.pushFrame(2, [7, 8, 9]);

    // Attach 2 virtual columns: v1 = ch1 + ch2, v2 = v1 * ch3
    const c1 = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'Sum12', expression: 'ch1 + ch2' },
        { id: 'v2', name: 'Prod', expression: 'v1 * ch3' },
      ],
      { physicalChannelCount: 3 }
    );
    buf.setVirtualChannelCount(c1.evaluators.length);
    buf.recomputeVirtualColumns(c1.evaluators);

    expect(buf.physicalChannelCount).toBe(3);
    expect(buf.virtualChannelCount).toBe(2);
    expect(buf.channelCount).toBe(5);
    expect(buf.getChannelValueAt(3, 0)).toBe(3);
    expect(buf.getChannelValueAt(4, 0)).toBe(9);
    expect(buf.getChannelValueAt(3, 2)).toBe(15);
    expect(buf.getChannelValueAt(4, 2)).toBe(135);

    // Expand physical channels from 3 to 4
    buf.pushFrame(3, [10, 20, 30, 40]);

    expect(buf.physicalChannelCount).toBe(4);
    expect(buf.virtualChannelCount).toBe(2);
    expect(buf.channelCount).toBe(6);
    expect(buf.virtualLayoutChanged).toBe(true);
    expect(onLayout).toHaveBeenCalledTimes(1);
    expect(onLayout).toHaveBeenCalledWith(4, 2);

    // Old rows for new physical channel 3 must be NaN; new row has 40
    expect(Number.isNaN(buf.getChannelValueAt(3, 0))).toBe(true);
    expect(Number.isNaN(buf.getChannelValueAt(3, 1))).toBe(true);
    expect(Number.isNaN(buf.getChannelValueAt(3, 2))).toBe(true);
    expect(buf.getChannelValueAt(3, 3)).toBe(40);

    // Existing virtual history shifted cleanly to [4, 5] before recompute
    expect(buf.getChannelValueAt(4, 0)).toBe(3);
    expect(buf.getChannelValueAt(5, 0)).toBe(9);
    expect(buf.getChannelValueAt(4, 2)).toBe(15);
    expect(buf.getChannelValueAt(5, 2)).toBe(135);

    // Recompile with 4 physical channels and recompute virtual columns
    const c2 = VirtualChannelBatchCompiler.compile(
      [
        { id: 'v1', name: 'Sum12', expression: 'ch1 + ch2' },
        { id: 'v2', name: 'Prod', expression: 'v1 * ch3' },
      ],
      { physicalChannelCount: 4 }
    );
    buf.recomputeVirtualColumns(c2.evaluators);

    expect(buf.virtualLayoutChanged).toBe(false);
    expect(buf.getChannelValueAt(4, 3)).toBe(30);
    expect(buf.getChannelValueAt(5, 3)).toBe(900);
    expect(buf.getLatestValues()[4]).toBe(30);
    expect(buf.getLatestValues()[5]).toBe(900);
  });

  it('preserves 1 us resolution at 3600s (3.6e9 us) via Float64 bypass for pushFrame & pushFlatBatch', () => {
    const buf = new ColumnarRingBuffer(128, 2);
    buf.enableHighPrecisionColumn(0);

    const baseUs = 3_600_000_000; // 3600 seconds in microseconds (> 2^24!)
    buf.pushFrame(0, [baseUs, 1.5]);
    buf.pushFrame(1, [baseUs + 1, 2.5]);
    buf.pushFrame(2, [baseUs + 2, 3.5]);

    // Confirm Float32 column loses 1 us precision while Float64 bypass retains exact 1 us step
    expect(buf.getChannelValueAt(0, 1) - buf.getChannelValueAt(0, 0)).toBe(0);
    expect(buf.getHighPrecValueAt(0, 0)).toBe(baseUs);
    expect(buf.getHighPrecValueAt(0, 1)).toBe(baseUs + 1);
    expect(buf.getHighPrecValueAt(0, 2)).toBe(baseUs + 2);

    // Also test pushFlatBatch with explicit highPrecValues Map
    const batchTs = new Float64Array([3, 4]);
    const batchVals = new Float32Array([baseUs + 3, 4.5, baseUs + 4, 5.5]);
    const hpMap = new Map<number, Float64Array>([
      [0, new Float64Array([baseUs + 3, baseUs + 4])],
    ]);
    buf.pushFlatBatch(batchTs, batchVals, 2, 2, hpMap);

    expect(buf.getHighPrecValueAt(0, 3)).toBe(baseUs + 3);
    expect(buf.getHighPrecValueAt(0, 4)).toBe(baseUs + 4);

    // Resize capacity keeps Float64 bypass intact
    buf.resizeCapacity(256);
    expect(buf.getHighPrecValueAt(0, 0)).toBe(baseUs);
    expect(buf.getHighPrecValueAt(0, 4)).toBe(baseUs + 4);
  });

  it('skips all-NaN break marker rows during recomputeVirtualColumns and keeps latestValues accurate', () => {
    const buf = new ColumnarRingBuffer(64, 2);
    buf.pushFrame(0, [10, 2]);
    buf.pushBreak(0.5);
    buf.pushFrame(1, [20, 4]);

    const compiled = VirtualChannelBatchCompiler.compile(
      [{ id: 'v1', name: 'Ratio', expression: 'ch1 / ch2' }],
      { physicalChannelCount: 2 }
    );
    buf.recomputeVirtualColumns(compiled.evaluators);

    expect(buf.getChannelValueAt(2, 0)).toBe(5);
    expect(Number.isNaN(buf.getChannelValueAt(2, 1))).toBe(true);
    expect(buf.getChannelValueAt(2, 2)).toBe(5);
    expect(buf.getLatestValues()).toEqual([20, 4, 5]);
  });

  it('supports HostBridgeTransport push streaming, ack flow control, and outbound send', async () => {
    const sent: Uint8Array[] = [];
    const acks: number[] = [];
    const received: Array<{ len: number; ts?: number }> = [];
    const onDisconnect = vi.fn();

    const transport = new HostBridgeTransport({
      onSend: (bytes) => {
        sent.push(bytes);
      },
      onAck: (seq) => {
        acks.push(seq);
      },
    });

    expect(transport.kind).toBe('host-bridge');
    expect(transport.isConnected).toBe(false);

    transport.onData((chunk, ts) => {
      received.push({ len: chunk.byteLength, ts });
    });
    transport.onDisconnect(onDisconnect);

    await transport.connect();
    expect(transport.isConnected).toBe(true);

    transport.pushChunk(new Uint8Array([1, 2, 3]), 12.5);
    transport.ack(7);
    await transport.write(new Uint8Array([0xa5, 0x5a]));

    expect(received).toEqual([{ len: 3, ts: 12.5 }]);
    expect(acks).toEqual([7]);
    expect(sent).toHaveLength(1);
    expect(Array.from(sent[0])).toEqual([0xa5, 0x5a]);
    expect(transport.stats.chunksReceived).toBe(1);
    expect(transport.stats.bytesReceived).toBe(3);
    expect(transport.stats.bytesSent).toBe(2);
    expect(transport.stats.lastAckSeq).toBe(7);

    await transport.disconnect('host closed');
    expect(transport.isConnected).toBe(false);
    expect(onDisconnect).toHaveBeenCalledWith('host closed');
  });
});
