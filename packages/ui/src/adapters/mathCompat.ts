import type {
  FftChannelReport,
  FftPeak,
  FftReport,
  FftScaleMode,
  FftTimeSource,
  FftTimestampUnit,
  FftWindowType,
} from '../types/hostBridge';

/**
 * 安全的虚拟轴表达式编译器（纯递归下降 AST 解析器，严禁 eval / new Function）。
 * 支持：
 * - 四则运算 & 幂运算：+, -, *, /, %, ^
 * - 括号 & 一元正负号：(...) , -x , +x
 * - 通道引用（1-based，大小写不敏感）：ch1, CH2, ch12
 * - 数学函数：sin, cos, tan, asin, acos, atan, atan2, abs, sqrt, exp, ln, log, log10, pow, min, max, floor, ceil, round, sign, clamp
 * - 常量：pi, e
 */

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

type AstNode =
  | { type: 'num'; value: number }
  | { type: 'ch'; index: number }
  | { type: 'unary'; op: '+' | '-'; arg: AstNode }
  | { type: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '^'; left: AstNode; right: AstNode }
  | { type: 'call'; name: string; args: AstNode[] };

export interface CompiledVirtualExpression {
  expression: string;
  referencedChannels: number[];
  evalRow: (values: ArrayLike<number>, length?: number) => number;
}

const MATH_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

const MATH_FUNCTIONS: Record<string, { min: number; max: number; fn: (...a: number[]) => number }> = {
  sin: { min: 1, max: 1, fn: Math.sin },
  cos: { min: 1, max: 1, fn: Math.cos },
  tan: { min: 1, max: 1, fn: Math.tan },
  asin: { min: 1, max: 1, fn: Math.asin },
  acos: { min: 1, max: 1, fn: Math.acos },
  atan: { min: 1, max: 1, fn: Math.atan },
  atan2: { min: 2, max: 2, fn: Math.atan2 },
  abs: { min: 1, max: 1, fn: Math.abs },
  sqrt: { min: 1, max: 1, fn: Math.sqrt },
  exp: { min: 1, max: 1, fn: Math.exp },
  ln: { min: 1, max: 1, fn: Math.log },
  log: { min: 1, max: 1, fn: Math.log },
  log10: { min: 1, max: 1, fn: Math.log10 },
  pow: { min: 2, max: 2, fn: Math.pow },
  min: { min: 2, max: 8, fn: Math.min },
  max: { min: 2, max: 8, fn: Math.max },
  floor: { min: 1, max: 1, fn: Math.floor },
  ceil: { min: 1, max: 1, fn: Math.ceil },
  round: { min: 1, max: 1, fn: Math.round },
  sign: { min: 1, max: 1, fn: Math.sign },
  clamp: {
    min: 3,
    max: 3,
    fn: (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v),
  },
};

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const c = input[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++;
      continue;
    }
    if ((c >= '0' && c <= '9') || (c === '.' && i + 1 < n && input[i + 1] >= '0' && input[i + 1] <= '9')) {
      const start = i;
      i++;
      while (i < n && ((input[i] >= '0' && input[i] <= '9') || input[i] === '.')) i++;
      if (i < n && (input[i] === 'e' || input[i] === 'E')) {
        i++;
        if (i < n && (input[i] === '+' || input[i] === '-')) i++;
        while (i < n && input[i] >= '0' && input[i] <= '9') i++;
      }
      const num = Number(input.slice(start, i));
      if (!Number.isFinite(num)) {
        throw new Error(`非法数字: "${input.slice(start, i)}"`);
      }
      tokens.push({ kind: 'num', value: num });
      continue;
    }
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_') {
      const start = i;
      i++;
      while (
        i < n &&
        ((input[i] >= 'a' && input[i] <= 'z') ||
          (input[i] >= 'A' && input[i] <= 'Z') ||
          (input[i] >= '0' && input[i] <= '9') ||
          input[i] === '_')
      ) {
        i++;
      }
      tokens.push({ kind: 'ident', value: input.slice(start, i) });
      continue;
    }
    if (c === '+' || c === '-' || c === '*' || c === '/' || c === '%' || c === '^') {
      tokens.push({ kind: 'op', value: c });
      i++;
      continue;
    }
    if (c === '(') {
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (c === ')') {
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (c === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    throw new Error(`未知字符: "${c}"`);
  }
  return tokens;
}

export function compileVirtualExpression(expression: string): CompiledVirtualExpression {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error('表达式不能为空');
  }
  const tokens = tokenize(trimmed);
  let pos = 0;
  const refs = new Set<number>();

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseExpr = (): AstNode => parseAddSub();

  const parseAddSub = (): AstNode => {
    let left = parseMulDiv();
    while (pos < tokens.length) {
      const tk = peek();
      if (tk.kind === 'op' && (tk.value === '+' || tk.value === '-')) {
        consume();
        left = { type: 'binary', op: tk.value, left, right: parseMulDiv() };
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): AstNode => {
    let left = parsePower();
    while (pos < tokens.length) {
      const tk = peek();
      if (tk.kind === 'op' && (tk.value === '*' || tk.value === '/' || tk.value === '%')) {
        consume();
        left = { type: 'binary', op: tk.value, left, right: parsePower() };
      } else {
        break;
      }
    }
    return left;
  };

  const parsePower = (): AstNode => {
    const base = parseUnary();
    const tk = peek();
    if (tk && tk.kind === 'op' && tk.value === '^') {
      consume();
      return { type: 'binary', op: '^', left: base, right: parsePower() };
    }
    return base;
  };

  const parseUnary = (): AstNode => {
    const tk = peek();
    if (tk && tk.kind === 'op' && (tk.value === '+' || tk.value === '-')) {
      consume();
      return { type: 'unary', op: tk.value, arg: parseUnary() };
    }
    return parsePrimary();
  };

  const parsePrimary = (): AstNode => {
    const tk = peek();
    if (!tk) throw new Error('表达式不完整');
    if (tk.kind === 'num') {
      consume();
      return { type: 'num', value: tk.value };
    }
    if (tk.kind === 'lparen') {
      consume();
      const inner = parseExpr();
      const close = peek();
      if (!close || close.kind !== 'rparen') throw new Error('缺少右括号 ")"');
      consume();
      return inner;
    }
    if (tk.kind === 'ident') {
      consume();
      const lower = tk.value.toLowerCase();
      if (peek()?.kind === 'lparen') {
        const fnDef = MATH_FUNCTIONS[lower];
        if (!fnDef) throw new Error(`未知函数: ${tk.value}`);
        consume(); // '('
        const args: AstNode[] = [];
        if (peek()?.kind !== 'rparen') {
          args.push(parseExpr());
          while (peek()?.kind === 'comma') {
            consume();
            args.push(parseExpr());
          }
        }
        if (peek()?.kind !== 'rparen') throw new Error(`函数 ${tk.value} 缺少右括号 ")"`);
        consume();
        if (args.length < fnDef.min || args.length > fnDef.max) {
          throw new Error(`函数 ${tk.value} 需要 ${fnDef.min}~${fnDef.max} 个参数`);
        }
        return { type: 'call', name: lower, args };
      }
      const chMatch = /^ch([1-9]\d*)$/i.exec(tk.value);
      if (chMatch) {
        const chIdx = parseInt(chMatch[1], 10) - 1;
        refs.add(chIdx);
        return { type: 'ch', index: chIdx };
      }
      if (lower in MATH_CONSTANTS) {
        return { type: 'num', value: MATH_CONSTANTS[lower] };
      }
      throw new Error(`未知标识符: "${tk.value}"（请使用 ch1, ch2... 或内置函数）`);
    }
    throw new Error('语法错误');
  };

  const ast = parseExpr();
  if (pos < tokens.length) {
    throw new Error('表达式尾部存在多余符号');
  }

  const evalNode = (node: AstNode, values: ArrayLike<number>, len: number): number => {
    switch (node.type) {
      case 'num':
        return node.value;
      case 'ch':
        if (node.index >= len) return Number.NaN;
        return values[node.index];
      case 'unary': {
        const v = evalNode(node.arg, values, len);
        return node.op === '-' ? -v : v;
      }
      case 'binary': {
        const l = evalNode(node.left, values, len);
        const r = evalNode(node.right, values, len);
        switch (node.op) {
          case '+':
            return l + r;
          case '-':
            return l - r;
          case '*':
            return l * r;
          case '/':
            return r === 0 ? Number.NaN : l / r;
          case '%':
            return r === 0 ? Number.NaN : l % r;
          case '^':
            return Math.pow(l, r);
        }
        return Number.NaN;
      }
      case 'call': {
        const fnDef = MATH_FUNCTIONS[node.name];
        const evaluated = node.args.map((a) => evalNode(a, values, len));
        return fnDef.fn(...evaluated);
      }
    }
  };

  return {
    expression: trimmed,
    referencedChannels: Array.from(refs).sort((a, b) => a - b),
    evalRow: (values: ArrayLike<number>, length?: number) => {
      const len = length ?? values.length;
      const out = evalNode(ast, values, len);
      return Number.isFinite(out) ? out : Number.NaN;
    },
  };
}

export function validateVirtualExpression(expression: string): string | null {
  try {
    compileVirtualExpression(expression);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * 原生高性能 Radix-2 Cooley-Tukey FFT 引擎（零依赖，支持 5 种窗函数 + 去直流 + 线性/dB + Top-3 寻峰 + 非单调时间戳告警）
 */

function buildWindow(size: number, type: FftWindowType): { weights: Float32Array; coherentGain: number } {
  const weights = new Float32Array(size);
  let sum = 0;
  const denom = Math.max(1, size - 1);
  for (let n = 0; n < size; n++) {
    let w = 1;
    const x = (2 * Math.PI * n) / denom;
    switch (type) {
      case 'rect':
        w = 1;
        break;
      case 'hann':
        w = 0.5 * (1 - Math.cos(x));
        break;
      case 'hamming':
        w = 0.54 - 0.46 * Math.cos(x);
        break;
      case 'blackman':
        w = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
        break;
      case 'flattop':
        w =
          0.21557895 -
          0.41663158 * Math.cos(x) +
          0.277263158 * Math.cos(2 * x) -
          0.083578947 * Math.cos(3 * x) +
          0.006947368 * Math.cos(4 * x);
        break;
    }
    weights[n] = w;
    sum += w;
  }
  return { weights, coherentGain: sum / Math.max(1, size) };
}

function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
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
  // Butterfly passes
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        re[i + j + half] = uRe - vRe;
        im[i + j] = uIm + vIm;
        im[i + j + half] = uIm - vIm;
        const nextRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextRe;
      }
    }
  }
}

export interface ComputeFftOptions {
  length: number;
  getTimestampMs: (idx: number) => number;
  getChannelValue: (ch: number, idx: number) => number;
  channelsMeta: Array<{ index: number; name: string; color: string }>;
  selectedChannels: number[];
  fftSize: number;
  windowType: FftWindowType;
  timeSource: FftTimeSource;
  timestampChannel: number;
  timestampUnit: FftTimestampUnit;
  removeDc: boolean;
  scaleMode: FftScaleMode;
}

const UNIT_TO_SEC: Record<FftTimestampUnit, number> = {
  us: 1e-6,
  ms: 1e-3,
  s: 1,
};

function findTopPeaks(
  frequencies: Float32Array,
  magnitudes: Float32Array,
  dbValues: Float32Array,
  removeDc: boolean,
  limit = 3
): FftPeak[] {
  const candidates: FftPeak[] = [];
  const startBin = removeDc ? 1 : 0;
  for (let i = Math.max(1, startBin); i < magnitudes.length - 1; i++) {
    const m = magnitudes[i];
    if (m >= magnitudes[i - 1] && m > magnitudes[i + 1] && m > 1e-9) {
      candidates.push({
        binIndex: i,
        frequencyHz: frequencies[i],
        amplitude: m,
        db: dbValues[i],
      });
    }
  }
  candidates.sort((a, b) => b.amplitude - a.amplitude);
  // Filter adjacent duplicate bins within 2 bins of an already picked peak
  const picked: FftPeak[] = [];
  for (const c of candidates) {
    if (picked.every((p) => Math.abs(p.binIndex - c.binIndex) >= 2)) {
      picked.push(c);
      if (picked.length >= limit) break;
    }
  }
  return picked;
}

export function computeFftReport(opts: ComputeFftOptions): FftReport {
  const fftSize = Math.max(256, Math.min(8192, 1 << Math.round(Math.log2(opts.fftSize || 1024))));
  const avail = opts.length;
  const count = Math.min(avail, fftSize);
  const startIdx = Math.max(0, avail - count);

  const empty: FftReport = {
    sampleRateHz: 0,
    fftSize,
    windowType: opts.windowType,
    timeSource: opts.timeSource,
    timestampChannel: opts.timestampChannel,
    timestampUnit: opts.timestampUnit,
    removeDc: opts.removeDc,
    scaleMode: opts.scaleMode,
    nonMonotonicWarning: false,
    nonMonotonicCount: 0,
    sampleCount: count,
    channels: [],
  };
  if (count < 4) return empty;

  // Estimate sample rate & detect non-monotonic timestamps
  let nonMonotonicCount = 0;
  let validDtCount = 0;
  let dtSumSec = 0;
  let prevTimeSec = Number.NaN;
  const scaleToSec = opts.timeSource === 'channel' ? UNIT_TO_SEC[opts.timestampUnit] : 1e-3;

  const timesSec = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const rawT =
      opts.timeSource === 'channel'
        ? opts.getChannelValue(opts.timestampChannel, startIdx + i)
        : opts.getTimestampMs(startIdx + i);
    const tSec = Number.isFinite(rawT) ? rawT * scaleToSec : Number.NaN;
    timesSec[i] = tSec;
    if (Number.isFinite(tSec) && Number.isFinite(prevTimeSec)) {
      const dt = tSec - prevTimeSec;
      if (dt <= 0) {
        nonMonotonicCount++;
      } else {
        dtSumSec += dt;
        validDtCount++;
      }
    }
    if (Number.isFinite(tSec)) prevTimeSec = tSec;
  }

  const avgDtSec = validDtCount > 0 ? dtSumSec / validDtCount : 0;
  const sampleRateHz = avgDtSec > 0 ? 1 / avgDtSec : 0;
  if (sampleRateHz <= 0 || !Number.isFinite(sampleRateHz)) {
    return { ...empty, nonMonotonicWarning: nonMonotonicCount > 0, nonMonotonicCount };
  }

  const { weights, coherentGain } = buildWindow(count, opts.windowType);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const bins = fftSize >> 1;
  const frequencies = new Float32Array(bins);
  const df = sampleRateHz / fftSize;
  for (let b = 0; b < bins; b++) {
    frequencies[b] = b * df;
  }

  const channelsOut: FftChannelReport[] = [];
  const normScale = 2 / (Math.max(1, count) * Math.max(1e-6, coherentGain));

  for (const chIdx of opts.selectedChannels) {
    const meta = opts.channelsMeta[chIdx];
    const samples = new Float64Array(count);
    let sum = 0;
    let validCount = 0;
    let lastValid = 0;
    for (let i = 0; i < count; i++) {
      const v = opts.getChannelValue(chIdx, startIdx + i);
      if (Number.isFinite(v)) {
        samples[i] = v;
        sum += v;
        validCount++;
        lastValid = v;
      } else {
        samples[i] = lastValid;
      }
    }
    if (validCount === 0) continue;

    const mean = sum / validCount;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < count; i++) {
      const x = opts.removeDc ? samples[i] - mean : samples[i];
      re[i] = x * weights[i];
    }

    fftInPlace(re, im);

    const magnitudes = new Float32Array(bins);
    const dbValues = new Float32Array(bins);
    let maxMag = 1e-9;
    let minDb = 0;
    let maxDb = -120;

    for (let b = 0; b < bins; b++) {
      const magRaw = Math.hypot(re[b], im[b]) * (b === 0 ? normScale * 0.5 : normScale);
      magnitudes[b] = magRaw;
      const db = 20 * Math.log10(Math.max(magRaw, 1e-6));
      dbValues[b] = db;
      if (b === 0 && opts.removeDc) continue;
      if (magRaw > maxMag) maxMag = magRaw;
      if (db < minDb) minDb = db;
      if (db > maxDb) maxDb = db;
    }

    const peaks = findTopPeaks(frequencies, magnitudes, dbValues, opts.removeDc, 3);
    channelsOut.push({
      channelIndex: chIdx,
      name: meta?.name || `CH${chIdx + 1}`,
      color: meta?.color || '#2dd4bf',
      frequencies,
      magnitudes,
      dbValues,
      peaks,
      dcValue: mean,
      maxMagnitude: maxMag,
      minDb: Math.max(-120, Math.min(minDb, maxDb - 20)),
      maxDb: Math.max(-110, maxDb + 3),
    });
  }

  return {
    sampleRateHz,
    fftSize,
    windowType: opts.windowType,
    timeSource: opts.timeSource,
    timestampChannel: opts.timestampChannel,
    timestampUnit: opts.timestampUnit,
    removeDc: opts.removeDc,
    scaleMode: opts.scaleMode,
    nonMonotonicWarning: nonMonotonicCount > 0,
    nonMonotonicCount,
    sampleCount: count,
    channels: channelsOut,
  };
}
