import { ByteRingBuffer } from '../buffer/ByteRingBuffer';
import type { ParsedDataFrame, ProtocolType } from '../types';

const JUSTFLOAT_TAIL = [0x00, 0x00, 0x80, 0x7f] as const;
const MAX_LINE_BYTES_WITHOUT_NEWLINE = 4096;

export interface CustomParserResult {
  values: number[] | null;
  frameByteLength: number;
  rawLineBytes?: Uint8Array;
}

export type CustomParserFn = (data: Uint8Array) => CustomParserResult;

export function compileCustomParser(functionBody: string): CustomParserFn {
  if (!functionBody || !functionBody.trim()) {
    throw new Error('Custom parser code cannot be empty.');
  }
  const fn = new Function('uint8ArrayData', functionBody) as CustomParserFn;
  // Smoke-validate with a dummy probe buffer
  const probe = fn(new Uint8Array([49, 44, 50, 10]));
  if (
    !probe ||
    typeof probe !== 'object' ||
    typeof probe.frameByteLength !== 'number'
  ) {
    throw new Error(
      'Custom parser must return { values: number[] | null, frameByteLength: number }.'
    );
  }
  return fn;
}

/**
 * Unified streaming parser for non-AresPlot protocols:
 * - default: comma / whitespace separated numbers ending with LF (\n or \r\n)
 * - firewater: "<optional prefix>:v1,v2,...,vN\n"
 * - justfloat: N * float32_le + [0x00, 0x00, 0x80, 0x7f] (O(N) single-pass scan)
 * - custom: user-provided JS parser body
 */
export class StreamProtocolParser {
  private readonly ring = new ByteRingBuffer(32768);
  private readonly decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  private protocol: Exclude<ProtocolType, 'aresplot'> = 'default';
  private customFn: CustomParserFn | null = null;

  constructor(protocol: Exclude<ProtocolType, 'aresplot'> = 'default', customCode?: string) {
    this.setProtocol(protocol, customCode);
  }

  reset(): void {
    this.ring.clear();
  }

  setProtocol(protocol: Exclude<ProtocolType, 'aresplot'>, customCode?: string): void {
    this.protocol = protocol;
    if (protocol === 'custom') {
      this.customFn = compileCustomParser(customCode || '');
    } else {
      this.customFn = null;
    }
  }

  feed(chunk: Uint8Array, timestampMs: number): ParsedDataFrame[] {
    this.ring.append(chunk);
    switch (this.protocol) {
      case 'default':
        return this.parseTextLines(timestampMs, false);
      case 'firewater':
        return this.parseTextLines(timestampMs, true);
      case 'justfloat':
        return this.parseJustFloatFrames(timestampMs);
      case 'custom':
        return this.parseCustomFrames(timestampMs);
    }
  }

  private parseTextLines(timestampMs: number, isFireWater: boolean): ParsedDataFrame[] {
    const out: ParsedDataFrame[] = [];

    while (this.ring.length > 0) {
      const lfIdx = this.ring.indexOfByte(0x0a);
      if (lfIdx === -1) {
        if (this.ring.length > MAX_LINE_BYTES_WITHOUT_NEWLINE) {
          const rawBytes = this.ring.readCopy(MAX_LINE_BYTES_WITHOUT_NEWLINE);
          out.push({ timestampMs, values: [], rawBytes, isUnidentified: true });
        }
        break;
      }

      const rawBytes = this.ring.readCopy(lfIdx + 1);
      const endOffset =
        rawBytes.length >= 2 && rawBytes[rawBytes.length - 2] === 0x0d
          ? rawBytes.length - 2
          : rawBytes.length - 1;
      let text = this.decoder.decode(rawBytes.subarray(0, endOffset)).trim();

      if (text.length === 0) {
        out.push({ timestampMs, values: [], rawBytes });
        continue;
      }

      if (isFireWater) {
        const colonIdx = text.lastIndexOf(':');
        if (colonIdx !== -1) {
          text = text.slice(colonIdx + 1).trim();
        }
      }

      const tokens = isFireWater ? text.split(',') : text.split(/[\s,]+/);
      const values: number[] = [];
      let allNumeric = tokens.length > 0;

      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i].trim();
        if (!tok) continue;
        const num = Number(tok);
        if (Number.isFinite(num)) {
          values.push(num);
        } else {
          allNumeric = false;
        }
      }

      out.push({
        timestampMs,
        values,
        rawBytes,
        isUnidentified: values.length === 0 && !allNumeric,
      });
    }

    return out;
  }

  /**
   * O(N) JustFloat parser.
   * Each valid frame is k * 4 bytes (k >= 1) of little-endian IEEE754 float32 followed by [0x00, 0x00, 0x80, 0x7f].
   */
  private parseJustFloatFrames(timestampMs: number): ParsedDataFrame[] {
    const out: ParsedDataFrame[] = [];

    while (this.ring.length >= 8) {
      const tailOffset = this.ring.indexOfSequence(JUSTFLOAT_TAIL);
      if (tailOffset === -1) {
        // Prevent unbounded memory growth if wrong protocol selected
        if (this.ring.length > 65536) {
          const dropped = this.ring.readCopy(this.ring.length - 4);
          out.push({ timestampMs, values: [], rawBytes: dropped, isUnidentified: true });
        }
        break;
      }

      if (tailOffset === 0) {
        // Empty tail without preceding floats: consume tail as unidentified sync bytes
        const rawBytes = this.ring.readCopy(4);
        out.push({ timestampMs, values: [], rawBytes, isUnidentified: true });
        continue;
      }

      const remainder = tailOffset % 4;
      if (remainder !== 0) {
        // Unaligned prefix noise before a real frame (e.g. 1..3 stray bytes at boot).
        // Strip the unaligned prefix bytes; if remaining bytes >= 4, parse the valid floats!
        const noiseBytes = this.ring.readCopy(remainder);
        out.push({ timestampMs, values: [], rawBytes: noiseBytes, isUnidentified: true });
        const alignedFloatBytes = tailOffset - remainder;
        if (alignedFloatBytes === 0) {
          const tailOnly = this.ring.readCopy(4);
          out.push({ timestampMs, values: [], rawBytes: tailOnly, isUnidentified: true });
          continue;
        }
        const rawFrame = this.ring.readCopy(alignedFloatBytes + 4);
        out.push({
          timestampMs,
          values: decodeFloat32ArrayLE(rawFrame, alignedFloatBytes / 4),
          rawBytes: rawFrame,
        });
        continue;
      }

      const rawFrame = this.ring.readCopy(tailOffset + 4);
      const floatCount = tailOffset / 4;
      out.push({
        timestampMs,
        values: decodeFloat32ArrayLE(rawFrame, floatCount),
        rawBytes: rawFrame,
      });
    }

    return out;
  }

  private parseCustomFrames(timestampMs: number): ParsedDataFrame[] {
    const out: ParsedDataFrame[] = [];
    if (!this.customFn) return out;

    while (this.ring.length > 0) {
      const view = this.ring.view();
      const res = this.customFn(view);
      if (!res || res.values === null || res.frameByteLength <= 0) {
        break;
      }
      const consumeLen = Math.min(res.frameByteLength, this.ring.length);
      const consumed = this.ring.readCopy(consumeLen);
      out.push({
        timestampMs,
        values: res.values,
        rawBytes: res.rawLineBytes ?? consumed,
      });
    }

    return out;
  }
}

function decodeFloat32ArrayLE(buf: Uint8Array, floatCount: number): number[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, floatCount * 4);
  const values = new Array<number>(floatCount);
  for (let i = 0; i < floatCount; i++) {
    values[i] = dv.getFloat32(i * 4, true);
  }
  return values;
}
