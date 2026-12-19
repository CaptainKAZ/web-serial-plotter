import {
  AresplotFrameParser,
  AresplotTimestampSynchronizer,
} from '../protocol/aresplot';
import { StreamProtocolParser } from '../protocol/parsers';
import type {
  AresAckStatusValue,
  ProtocolType,
  SimulatedConfig,
} from '../types';

export type WorkerInboundMessage =
  | {
      type: 'initClock';
      hostTimeOrigin: number;
    }
  | {
      type: 'configure';
      protocol: ProtocolType;
      customCode?: string;
      /** Optional 0-based physical column whose raw Float64 values should be forwarded via highPrecTimestamps. */
      highPrecChannel?: number | null;
    }
  | {
      type: 'setRawForward';
      enabled: boolean;
    }
  | {
      type: 'startSim';
      config: SimulatedConfig;
    }
  | {
      type: 'updateSim';
      config: SimulatedConfig;
    }
  | {
      type: 'stop';
    }
  | {
      type: 'resetParser';
    }
  | {
      type: 'feedChunk';
      chunk: Uint8Array;
      timestampMs?: number;
    };

export interface WorkerAckPayload {
  ackCmdId: number;
  status: AresAckStatusValue;
  maxMonitorVars: number | null;
}

export type WorkerOutboundMessage =
  | {
      type: 'flatBatch';
      frameCount: number;
      channelCount: number;
      timestamps: Float64Array;
      values: Float32Array;
      /** Optional Float64 bypass values (e.g. un-truncated microsecond timestamps per physical column). */
      highPrecTimestamps?: Float64Array;
      rawStream: Uint8Array | null;
      droppedRawBytes: number;
    }
  | {
      type: 'ack';
      payload: WorkerAckPayload;
    }
  | {
      type: 'mcuError';
      errorCode: number;
      message: string;
    }
  | {
      type: 'warn';
      message: string;
    }
  | {
      type: 'error';
      message: string;
    };

const BATCH_FLUSH_INTERVAL_MS = 12;
// Backpressure cap: max 24 KB of raw terminal bytes transferred per 12 ms tick (~2 MB/s UI terminal ceiling)
const MAX_RAW_BYTES_PER_FLUSH = 24 * 1024;

let activeProtocol: ProtocolType = 'default';
let forwardRawStream = true;
let highPrecChannel: number | null = null;
// Offset added to worker's performance.now() so worker timestamps align 100% with main-thread performance.now()
let hostOriginOffsetMs = 0;

function hostNowMs(): number {
  return performance.now() + hostOriginOffsetMs;
}

const aresParser = new AresplotFrameParser();
const aresTimeSync = new AresplotTimestampSynchronizer();
const streamParser = new StreamProtocolParser('default');

let simTimer: ReturnType<typeof setInterval> | null = null;
let simConfig: SimulatedConfig = {
  numChannels: 4,
  frequencyHz: 1000,
  amplitude: 1,
  noiseLevel: 0.04,
};
let simStartMs = 0;
let simLastTickMs = 0;

// Staging queues for parsed real hardware frames between 12 ms flushes
let stagedTimestamps: number[] = [];
let stagedRows: number[][] = [];
let maxStagedChannels = 0;

// Pre-allocated coalescing circular tail buffer for raw terminal stream
const rawTailBuffer = new Uint8Array(MAX_RAW_BYTES_PER_FLUSH);
let rawTailWritePos = 0;
let rawTailLen = 0;
let rawDroppedBytes = 0;

let flushTimer: ReturnType<typeof setTimeout> | null = null;

function postOut(msg: WorkerOutboundMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    (self as unknown as Worker).postMessage(msg, transfer);
  } else {
    (self as unknown as Worker).postMessage(msg);
  }
}

function appendRawToTail(bytes: Uint8Array): void {
  if (!forwardRawStream || bytes.byteLength === 0) return;
  const len = bytes.byteLength;

  if (len >= MAX_RAW_BYTES_PER_FLUSH) {
    rawDroppedBytes += rawTailLen + (len - MAX_RAW_BYTES_PER_FLUSH);
    rawTailBuffer.set(bytes.subarray(len - MAX_RAW_BYTES_PER_FLUSH), 0);
    rawTailWritePos = 0;
    rawTailLen = MAX_RAW_BYTES_PER_FLUSH;
    return;
  }

  const overflow = rawTailLen + len - MAX_RAW_BYTES_PER_FLUSH;
  if (overflow > 0) {
    rawDroppedBytes += overflow;
    rawTailLen -= overflow;
  }

  const firstCopy = Math.min(len, MAX_RAW_BYTES_PER_FLUSH - rawTailWritePos);
  rawTailBuffer.set(bytes.subarray(0, firstCopy), rawTailWritePos);
  if (firstCopy < len) {
    rawTailBuffer.set(bytes.subarray(firstCopy), 0);
  }
  rawTailWritePos = (rawTailWritePos + len) % MAX_RAW_BYTES_PER_FLUSH;
  rawTailLen += len;
}

function drainCoalescedRaw(): { raw: Uint8Array | null; dropped: number } {
  if (rawTailLen === 0) {
    const d = rawDroppedBytes;
    rawDroppedBytes = 0;
    return { raw: null, dropped: d };
  }
  const out = new Uint8Array(rawTailLen);
  const start =
    (rawTailWritePos - rawTailLen + MAX_RAW_BYTES_PER_FLUSH) % MAX_RAW_BYTES_PER_FLUSH;
  const firstPart = Math.min(rawTailLen, MAX_RAW_BYTES_PER_FLUSH - start);
  out.set(rawTailBuffer.subarray(start, start + firstPart), 0);
  if (firstPart < rawTailLen) {
    out.set(rawTailBuffer.subarray(0, rawTailLen - firstPart), firstPart);
  }
  const dropped = rawDroppedBytes;
  rawTailWritePos = 0;
  rawTailLen = 0;
  rawDroppedBytes = 0;
  return { raw: out, dropped };
}

function flushPending(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const frameCount = stagedTimestamps.length;
  const { raw, dropped } = drainCoalescedRaw();

  if (frameCount === 0 && raw === null) {
    return;
  }

  const channelCount = maxStagedChannels;
  const tsArr = new Float64Array(frameCount);
  const valArr = new Float32Array(frameCount * channelCount);
  const hpArr =
    highPrecChannel !== null && frameCount > 0 && channelCount > highPrecChannel
      ? new Float64Array(frameCount)
      : undefined;
  if (hpArr) hpArr.fill(Number.NaN);

  if (frameCount > 0 && channelCount > 0) {
    valArr.fill(Number.NaN);
    for (let f = 0; f < frameCount; f++) {
      tsArr[f] = stagedTimestamps[f];
      const row = stagedRows[f];
      const base = f * channelCount;
      for (let c = 0; c < row.length; c++) {
        valArr[base + c] = row[c];
      }
      if (hpArr && highPrecChannel !== null && highPrecChannel < row.length) {
        hpArr[f] = row[highPrecChannel];
      }
    }
  }

  stagedTimestamps = [];
  stagedRows = [];
  maxStagedChannels = 0;

  const transfers: Transferable[] = [tsArr.buffer, valArr.buffer];
  if (hpArr) transfers.push(hpArr.buffer);
  if (raw) transfers.push(raw.buffer);

  postOut(
    {
      type: 'flatBatch',
      frameCount,
      channelCount,
      timestamps: tsArr,
      values: valArr,
      highPrecTimestamps: hpArr,
      rawStream: raw,
      droppedRawBytes: dropped,
    },
    transfers
  );
}

function scheduleFlush(): void {
  if (flushTimer === null) {
    flushTimer = setTimeout(flushPending, BATCH_FLUSH_INTERVAL_MS);
  }
}

function stopSimulation(): void {
  if (simTimer !== null) {
    clearInterval(simTimer);
    simTimer = null;
  }
}

/**
 * Ultra-fast zero-GC ASCII float formatter (`-12.345`) directly into a Uint8Array buffer.
 * Avoids creating thousands of temporary JS strings per second during high-frequency SIM stress tests!
 */
function writeAsciiFloat3(out: Uint8Array, pos: number, value: number): number {
  let v = value;
  if (v < 0) {
    out[pos++] = 0x2d; // '-'
    v = -v;
  }
  const scaled = Math.round(v * 1000);
  let intPart = Math.floor(scaled / 1000);
  const fracPart = scaled - intPart * 1000;

  if (intPart === 0) {
    out[pos++] = 0x30; // '0'
  } else {
    // Write integer digits in reverse then flip
    const start = pos;
    while (intPart > 0) {
      const next = Math.floor(intPart / 10);
      out[pos++] = 0x30 + (intPart - next * 10);
      intPart = next;
    }
    for (let l = start, r = pos - 1; l < r; l++, r--) {
      const tmp = out[l];
      out[l] = out[r];
      out[r] = tmp;
    }
  }

  out[pos++] = 0x2e; // '.'
  const d1 = Math.floor(fracPart / 100);
  const rem = fracPart - d1 * 100;
  const d2 = Math.floor(rem / 10);
  const d3 = rem - d2 * 10;
  out[pos++] = 0x30 + d1;
  out[pos++] = 0x30 + d2;
  out[pos++] = 0x30 + d3;
  return pos;
}

// Reusable scratch buffer for zero-GC simulated terminal frame formatting
let simAsciiScratch = new Uint8Array(65536);

function startSimulation(cfg: SimulatedConfig): void {
  stopSimulation();
  simConfig = cfg;
  simStartMs = hostNowMs();
  simLastTickMs = simStartMs;

  simTimer = setInterval(() => {
    const now = hostNowMs();
    const dtMs = Math.max(1, now - simLastTickMs);
    const frameCount = Math.max(1, Math.round((simConfig.frequencyHz * dtMs) / 1000));
    const channelCount = Math.max(1, simConfig.numChannels);

    // Zero intermediate JS objects: write directly into transferable TypedArrays!
    const timestamps = new Float64Array(frameCount);
    const values = new Float32Array(frameCount * channelCount);
    const amp = simConfig.amplitude;
    const noiseAmp = 2 * (simConfig.noiseLevel ?? 0.04) * amp;

    // Ensure scratch capacity if terminal forwarding is active (~14 bytes per float + CRLF)
    let asciiPos = 0;
    if (forwardRawStream) {
      const maxBytesNeeded = frameCount * (channelCount * 14 + 4);
      if (maxBytesNeeded > simAsciiScratch.length) {
        simAsciiScratch = new Uint8Array(Math.max(maxBytesNeeded, simAsciiScratch.length * 2));
      }
    }

    for (let f = 0; f < frameCount; f++) {
      const ts = simLastTickMs + (dtMs * (f + 1)) / frameCount;
      timestamps[f] = ts;
      const elapsedSec = (ts - simStartMs) / 1000;
      const base = f * channelCount;

      for (let ch = 0; ch < channelCount; ch++) {
        const phase = (ch * Math.PI) / 4;
        const freq = 1 + ch * 0.5;
        const val =
          amp * Math.sin(2 * Math.PI * freq * elapsedSec + phase) +
          (Math.random() - 0.5) * noiseAmp;
        values[base + ch] = val;

        if (forwardRawStream) {
          if (ch > 0) simAsciiScratch[asciiPos++] = 0x2c; // ','
          asciiPos = writeAsciiFloat3(simAsciiScratch, asciiPos, val);
        }
      }

      if (forwardRawStream) {
        simAsciiScratch[asciiPos++] = 0x0d; // '\r'
        simAsciiScratch[asciiPos++] = 0x0a; // '\n'
      }
    }

    let rawOut: Uint8Array | null = null;
    let droppedOut = 0;
    if (forwardRawStream && asciiPos > 0) {
      appendRawToTail(simAsciiScratch.subarray(0, asciiPos));
      const drained = drainCoalescedRaw();
      rawOut = drained.raw;
      droppedOut = drained.dropped;
    }

    simLastTickMs = now;
    const transfers: Transferable[] = [timestamps.buffer, values.buffer];
    if (rawOut) transfers.push(rawOut.buffer);

    postOut(
      {
        type: 'flatBatch',
        frameCount,
        channelCount,
        timestamps,
        values,
        rawStream: rawOut,
        droppedRawBytes: droppedOut,
      },
      transfers
    );
  }, BATCH_FLUSH_INTERVAL_MS);
}

function applyProtocolConfig(protocol: ProtocolType, customCode?: string): void {
  activeProtocol = protocol;
  aresParser.reset();
  aresTimeSync.reset();
  streamParser.reset();

  if (protocol !== 'aresplot') {
    try {
      streamParser.setProtocol(protocol, customCode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      postOut({ type: 'error', message: `Custom parser error: ${msg}` });
      activeProtocol = 'default';
      streamParser.setProtocol('default');
    }
  }
}

function stageSample(ts: number, vals: number[]): void {
  if (vals.length === 0) return;
  stagedTimestamps.push(ts);
  stagedRows.push(vals);
  if (vals.length > maxStagedChannels) {
    maxStagedChannels = vals.length;
  }
}

function handleFeedChunk(chunk: Uint8Array, nowMs: number): void {
  if (chunk.byteLength === 0) return;

  if (activeProtocol === 'aresplot') {
    const events = aresParser.feed(chunk);
    for (const ev of events) {
      if (ev.type === 'data') {
        const synced = aresTimeSync.mapToHostTime(ev.mcuTimestampMs, nowMs);
        if (synced.drifted) {
          postOut({
            type: 'warn',
            message: 'AresPlot MCU timestamp drift/reset detected; timeline resynchronized.',
          });
        }
        stageSample(synced.timestampMs, ev.values);
        appendRawToTail(ev.rawFrame);
      } else if (ev.type === 'ack') {
        postOut({
          type: 'ack',
          payload: {
            ackCmdId: ev.ackCmdId,
            status: ev.status,
            maxMonitorVars: ev.maxMonitorVars,
          },
        });
        appendRawToTail(ev.rawFrame);
      } else if (ev.type === 'error_report') {
        postOut({
          type: 'mcuError',
          errorCode: ev.errorCode,
          message: ev.message,
        });
        appendRawToTail(ev.rawFrame);
      } else if (ev.type === 'unidentified') {
        appendRawToTail(ev.rawBytes);
        if (ev.warning) {
          postOut({ type: 'warn', message: ev.warning });
        }
      }
    }
  } else {
    // Coalesce raw incoming chunk directly once instead of slicing per line
    appendRawToTail(chunk);
    const frames = streamParser.feed(chunk, nowMs);
    for (const f of frames) {
      if (f.values.length > 0) {
        stageSample(f.timestampMs, f.values);
      }
    }
  }

  scheduleFlush();
}

self.onmessage = (e: MessageEvent<WorkerInboundMessage>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'initClock':
      if (typeof performance.timeOrigin === 'number' && Number.isFinite(msg.hostTimeOrigin)) {
        hostOriginOffsetMs = Math.max(0, performance.timeOrigin - msg.hostTimeOrigin);
      }
      break;
    case 'configure':
      if (msg.highPrecChannel !== undefined) {
        highPrecChannel =
          msg.highPrecChannel !== null && msg.highPrecChannel >= 0
            ? Math.floor(msg.highPrecChannel)
            : null;
      }
      applyProtocolConfig(msg.protocol, msg.customCode);
      break;
    case 'setRawForward':
      forwardRawStream = msg.enabled;
      if (!msg.enabled) {
        rawTailWritePos = 0;
        rawTailLen = 0;
        rawDroppedBytes = 0;
      }
      break;
    case 'startSim':
      startSimulation(msg.config);
      break;
    case 'updateSim':
      simConfig = msg.config;
      break;
    case 'stop':
      stopSimulation();
      flushPending();
      break;
    case 'resetParser':
      aresParser.reset();
      aresTimeSync.reset();
      streamParser.reset();
      break;
    case 'feedChunk':
      handleFeedChunk(msg.chunk, msg.timestampMs ?? hostNowMs());
      break;
  }
};
