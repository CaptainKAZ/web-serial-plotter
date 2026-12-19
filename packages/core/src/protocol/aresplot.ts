import { ByteRingBuffer } from '../buffer/ByteRingBuffer';
import {
  AresAckStatus,
  type AresAckStatusValue,
  type AresOriginalTypeValue,
} from '../types';

export const ARESPLOT_SOP = 0xa5;
export const ARESPLOT_EOP = 0x5a;

export const ARESPLOT_CMD = {
  START_MONITOR: 0x01,
  SET_VARIABLE: 0x02,
  SET_SAMPLE_RATE: 0x03,
  MONITOR_DATA: 0x81,
  ACK: 0x82,
  ERROR_REPORT: 0x8f,
} as const;

const HEADER_SIZE = 4; // SOP(1) + CMD(1) + LEN(2)
const TRAILER_SIZE = 2; // CHECKSUM(1) + EOP(1)
const MAX_PAYLOAD_LEN = 2048;

export interface AresplotMonitorSymbolSpec {
  address: number;
  originalType: AresOriginalTypeValue;
}

export type AresplotParsedEvent =
  | {
      type: 'data';
      mcuTimestampMs: number;
      values: number[];
      rawFrame: Uint8Array;
    }
  | {
      type: 'ack';
      ackCmdId: number;
      status: AresAckStatusValue;
      maxMonitorVars: number | null;
      rawFrame: Uint8Array;
    }
  | {
      type: 'error_report';
      errorCode: number;
      message: string;
      rawFrame: Uint8Array;
    }
  | {
      type: 'unidentified';
      rawBytes: Uint8Array;
      warning?: string;
    };

export function calculateAresplotChecksum(
  cmdId: number,
  payloadLen: number,
  payload: Uint8Array
): number {
  let cs = cmdId & 0xff;
  cs ^= payloadLen & 0xff;
  cs ^= (payloadLen >>> 8) & 0xff;
  for (let i = 0; i < payload.length; i++) {
    cs ^= payload[i];
  }
  return cs & 0xff;
}

function wrapAresplotFrame(cmdId: number, payload: Uint8Array): Uint8Array {
  const payloadLen = payload.byteLength;
  const frame = new Uint8Array(HEADER_SIZE + payloadLen + TRAILER_SIZE);
  frame[0] = ARESPLOT_SOP;
  frame[1] = cmdId & 0xff;
  frame[2] = payloadLen & 0xff;
  frame[3] = (payloadLen >>> 8) & 0xff;
  frame.set(payload, HEADER_SIZE);
  frame[HEADER_SIZE + payloadLen] = calculateAresplotChecksum(cmdId, payloadLen, payload);
  frame[HEADER_SIZE + payloadLen + 1] = ARESPLOT_EOP;
  return frame;
}

/**
 * CMD_START_MONITOR (0x01): Start / update / stop (when symbols is empty) variable monitoring.
 */
export function buildStartMonitorFrame(symbols: ReadonlyArray<AresplotMonitorSymbolSpec>): Uint8Array {
  if (symbols.length > 255) {
    throw new RangeError('AresPlot supports at most 255 monitored variables per frame.');
  }
  const payloadLen = 1 + symbols.length * 5;
  const payload = new Uint8Array(payloadLen);
  const view = new DataView(payload.buffer);
  view.setUint8(0, symbols.length);

  let offset = 1;
  for (const sym of symbols) {
    view.setUint32(offset, sym.address >>> 0, true);
    view.setUint8(offset + 4, sym.originalType & 0xff);
    offset += 5;
  }
  return wrapAresplotFrame(ARESPLOT_CMD.START_MONITOR, payload);
}

/**
 * CMD_SET_VARIABLE (0x02): Live-modify a target MCU memory variable (converted from FP32 on MCU).
 * Payload layout (9 bytes): Address (uint32 LE) + OriginalType (uint8) + Value (float32 LE).
 */
export function buildSetVariableFrame(
  address: number,
  originalType: AresOriginalTypeValue,
  value: number
): Uint8Array {
  if (!Number.isFinite(value)) {
    throw new TypeError('Variable value must be a finite number.');
  }
  const payload = new Uint8Array(9);
  const view = new DataView(payload.buffer);
  view.setUint32(0, address >>> 0, true);
  view.setUint8(4, originalType & 0xff);
  view.setFloat32(5, value, true);
  return wrapAresplotFrame(ARESPLOT_CMD.SET_VARIABLE, payload);
}

/**
 * CMD_SET_SAMPLE_RATE (0x03): Request MCU sampling frequency in Hz (0 = default / max speed).
 * Payload layout (4 bytes): SampleRateHz (uint32 LE).
 */
export function buildSetSampleRateFrame(sampleRateHz: number): Uint8Array {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz < 0) {
    throw new RangeError('Sample rate must be >= 0 Hz.');
  }
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, Math.round(sampleRateHz) >>> 0, true);
  return wrapAresplotFrame(ARESPLOT_CMD.SET_SAMPLE_RATE, payload);
}

export function formatAckStatus(status: number): string {
  switch (status) {
    case AresAckStatus.OK:
      return 'OK';
    case AresAckStatus.ERROR_CHECKSUM:
      return 'ERROR_CHECKSUM';
    case AresAckStatus.ERROR_UNKNOWN_CMD:
      return 'ERROR_UNKNOWN_CMD';
    case AresAckStatus.ERROR_INVALID_PAYLOAD:
      return 'ERROR_INVALID_PAYLOAD';
    case AresAckStatus.ERROR_ADDR_INVALID:
      return 'ERROR_ADDR_INVALID';
    case AresAckStatus.ERROR_TYPE_UNSUPPORTED:
      return 'ERROR_TYPE_UNSUPPORTED';
    case AresAckStatus.ERROR_RATE_UNACHIEVABLE:
      return 'ERROR_RATE_UNACHIEVABLE';
    case AresAckStatus.ERROR_MCU_BUSY_OR_LIMIT:
      return 'ERROR_MCU_BUSY_OR_LIMIT';
    default:
      return `ERROR_0x${status.toString(16).toUpperCase()}`;
  }
}

/**
 * Stream frame parser with 1-byte sliding resynchronization.
 * Fixes the v1 bug where a false 0xA5 byte in noise/logs discarded up to 2054 bytes of subsequent valid frames.
 */
export class AresplotFrameParser {
  private readonly ring = new ByteRingBuffer(32768);
  private readonly textDecoder = new TextDecoder('utf-8', { fatal: false });

  reset(): void {
    this.ring.clear();
  }

  feed(chunk: Uint8Array): AresplotParsedEvent[] {
    this.ring.append(chunk);
    const events: AresplotParsedEvent[] = [];
    let skippedNoise: number[] = [];

    const flushSkippedNoise = (warning?: string) => {
      if (skippedNoise.length > 0) {
        events.push({
          type: 'unidentified',
          rawBytes: new Uint8Array(skippedNoise),
          warning,
        });
        skippedNoise = [];
      }
    };

    while (this.ring.length > 0) {
      const sopIdx = this.ring.indexOfByte(ARESPLOT_SOP);
      if (sopIdx === -1) {
        const noise = this.ring.readCopy(this.ring.length);
        for (let i = 0; i < noise.length; i++) skippedNoise.push(noise[i]);
        flushSkippedNoise();
        break;
      }

      if (sopIdx > 0) {
        const prefix = this.ring.readCopy(sopIdx);
        for (let i = 0; i < prefix.length; i++) skippedNoise.push(prefix[i]);
      }

      // Now buffer starts with SOP (0xA5). Wait if full header hasn't arrived yet.
      if (this.ring.length < HEADER_SIZE) {
        flushSkippedNoise();
        break;
      }

      const cmdId = this.ring.peekByte(1);
      const payloadLen = this.ring.peekUint16LE(2);

      // Slide by ONLY 1 byte if payloadLen is implausible, preserving any real SOP right behind it
      if (payloadLen > MAX_PAYLOAD_LEN) {
        skippedNoise.push(this.ring.peekByte(0));
        this.ring.consume(1);
        continue;
      }

      const totalFrameLen = HEADER_SIZE + payloadLen + TRAILER_SIZE;
      if (this.ring.length < totalFrameLen) {
        flushSkippedNoise();
        break;
      }

      const view = this.ring.view();
      const payloadView = view.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen);
      const expectedChecksum = view[HEADER_SIZE + payloadLen];
      const eop = view[totalFrameLen - 1];
      const actualChecksum = calculateAresplotChecksum(cmdId, payloadLen, payloadView);

      if (eop !== ARESPLOT_EOP || actualChecksum !== expectedChecksum) {
        // False SOP or corrupted byte: advance by 1 byte so subsequent valid frames are never swallowed!
        skippedNoise.push(this.ring.peekByte(0));
        this.ring.consume(1);
        continue;
      }

      // Valid frame confirmed! Flush any preceding noise first.
      flushSkippedNoise();
      const rawFrame = this.ring.readCopy(totalFrameLen);
      const payload = rawFrame.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen);
      const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

      switch (cmdId) {
        case ARESPLOT_CMD.MONITOR_DATA: {
          if (payload.byteLength < 4 || (payload.byteLength - 4) % 4 !== 0) {
            events.push({
              type: 'unidentified',
              rawBytes: rawFrame,
              warning: `Invalid MONITOR_DATA payload size (${payload.byteLength})`,
            });
            break;
          }
          const mcuTimestampMs = dv.getUint32(0, true);
          const count = (payload.byteLength - 4) / 4;
          const values = new Array<number>(count);
          for (let i = 0; i < count; i++) {
            values[i] = dv.getFloat32(4 + i * 4, true);
          }
          events.push({ type: 'data', mcuTimestampMs, values, rawFrame });
          break;
        }
        case ARESPLOT_CMD.ACK: {
          if (payload.byteLength < 2) {
            events.push({
              type: 'unidentified',
              rawBytes: rawFrame,
              warning: 'Invalid ACK payload length',
            });
            break;
          }
          const ackCmdId = dv.getUint8(0);
          const status = dv.getUint8(1) as AresAckStatusValue;
          const maxMonitorVars =
            payload.byteLength >= 3 && dv.getUint8(2) > 0 ? dv.getUint8(2) : null;
          events.push({ type: 'ack', ackCmdId, status, maxMonitorVars, rawFrame });
          break;
        }
        case ARESPLOT_CMD.ERROR_REPORT: {
          if (payload.byteLength < 1) {
            events.push({
              type: 'unidentified',
              rawBytes: rawFrame,
              warning: 'Empty ERROR_REPORT payload',
            });
            break;
          }
          const errorCode = dv.getUint8(0);
          const message = this.textDecoder.decode(payload.subarray(1));
          events.push({ type: 'error_report', errorCode, message, rawFrame });
          break;
        }
        default: {
          events.push({
            type: 'unidentified',
            rawBytes: rawFrame,
            warning: `Unknown AresPlot CMD ID 0x${cmdId.toString(16)}`,
          });
          break;
        }
      }
    }

    flushSkippedNoise();
    return events;
  }
}

/**
 * Calibrates MCU uint32 millisecond tick timestamps to host monotonic timeline,
 * smoothly handling uint32 wrap-around and large MCU reset jumps.
 */
export class AresplotTimestampSynchronizer {
  private biasMs: number | null = null;
  private lastMcuTs: number | null = null;
  private wrapOffsetMs = 0;
  private readonly driftThresholdMs: number;

  constructor(driftThresholdMs = 800) {
    this.driftThresholdMs = driftThresholdMs;
  }

  reset(): void {
    this.biasMs = null;
    this.lastMcuTs = null;
    this.wrapOffsetMs = 0;
  }

  mapToHostTime(mcuTimestampMs: number, hostNowMs: number): { timestampMs: number; drifted: boolean } {
    if (this.lastMcuTs !== null) {
      // Detect 32-bit uint32 tick wrap-around (~49.7 days)
      if (this.lastMcuTs > 0xf000_0000 && mcuTimestampMs < 0x1000_0000) {
        this.wrapOffsetMs += 0x1_0000_0000;
      }
    }
    this.lastMcuTs = mcuTimestampMs;
    const unwrappedMcu = mcuTimestampMs + this.wrapOffsetMs;

    if (this.biasMs === null) {
      this.biasMs = hostNowMs - unwrappedMcu;
      return { timestampMs: hostNowMs, drifted: false };
    }

    const currentBias = hostNowMs - unwrappedMcu;
    if (Math.abs(currentBias - this.biasMs) > this.driftThresholdMs) {
      // MCU reset or stalled breakpoint resume
      this.biasMs = currentBias;
      return { timestampMs: hostNowMs, drifted: true };
    }

    return { timestampMs: unwrappedMcu + this.biasMs, drifted: false };
  }
}
