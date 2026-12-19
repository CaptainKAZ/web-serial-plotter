/**
 * Zero-eval, CSP-safe virtual channel expression compiler and evaluator.
 * Uses a hand-written recursive descent lexer/parser that compiles expressions
 * directly into flat Reverse Polish Notation (RPN) instruction arrays evaluated
 * on a pre-allocated Float64Array(64) stack with zero heap allocations.
 */

export interface VirtualChannelDef {
  id: string;
  name: string;
  expression: string;
  color?: string;
  visible?: boolean;
  enabled?: boolean;
}

export type VirtualChannelStatus = 'ready' | 'pending' | 'error';

export interface CompiledVirtualChannel {
  id: string;
  name: string;
  expression: string;
  status: VirtualChannelStatus;
  /** Physical slot offset inside ColumnarRingBuffer (P + execSlot) when ready, or -1 otherwise. */
  columnIndex: number;
  /** 0-based slot index within the compiled `evaluators` array when ready, or -1 otherwise. */
  virtualSlotIndex: number;
  /** 0-based physical column indices referenced directly by this expression. */
  physicalDependencies: number[];
  /** Virtual channel IDs referenced by this expression. */
  virtualDependencies: string[];
  /** Human-readable bilingual error or pending reason (never throws uncaught). */
  error?: string;
  evaluate(getValue: (ch: number) => number, outIndex?: number): number;
}

export interface VirtualChannelBatchCompileContext {
  physicalChannelCount: number;
  /** Optional channel aliases / ELF symbol names mapped to 0-based physical indices. */
  channelNames?: ReadonlyArray<string>;
}

export interface VirtualChannelBatchCompileResult {
  channels: CompiledVirtualChannel[];
  /** Ready channels ordered by DAG topological dependencies. */
  executionOrder: CompiledVirtualChannel[];
  /** Ready evaluators aligned with `executionOrder` for direct pass into ColumnarRingBuffer.recomputeVirtualColumns(). */
  evaluators: Array<(getValue: (ch: number) => number, outIndex: number) => number>;
  errors: Array<{ id: string; message: string }>;
  hasCycle: boolean;
  pendingCount: number;
}

// ---------------------------------------------------------------------------
// RPN Instruction Set & Shared Zero-GC Evaluation Stack
// ---------------------------------------------------------------------------

const enum Op {
  PUSH_CONST = 0,
  PUSH_PHYS = 1,
  PUSH_VIRT_SLOT = 2,
  ADD = 3,
  SUB = 4,
  MUL = 5,
  DIV = 6,
  MOD = 7,
  POW = 8,
  NEG = 9,
  FN_ABS = 10,
  FN_SQRT = 11,
  FN_SIN = 12,
  FN_COS = 13,
  FN_TAN = 14,
  FN_ATAN2 = 15,
  FN_HYPOT = 16,
  FN_MIN = 17,
  FN_MAX = 18,
  FN_CLAMP = 19,
  FN_LOG10 = 20,
  FN_EXP = 21,
}

const EVAL_STACK_CAPACITY = 64;
const SHARED_STACK = new Float64Array(EVAL_STACK_CAPACITY);

const BUILTIN_CONSTANTS: Readonly<Record<string, number>> = {
  pi: Math.PI,
  e: Math.E,
};

interface FunctionSpec {
  op: Op;
  minArgs: number;
  maxArgs: number;
}

const BUILTIN_FUNCTIONS: Readonly<Record<string, FunctionSpec>> = {
  abs: { op: Op.FN_ABS, minArgs: 1, maxArgs: 1 },
  sqrt: { op: Op.FN_SQRT, minArgs: 1, maxArgs: 1 },
  sin: { op: Op.FN_SIN, minArgs: 1, maxArgs: 1 },
  cos: { op: Op.FN_COS, minArgs: 1, maxArgs: 1 },
  tan: { op: Op.FN_TAN, minArgs: 1, maxArgs: 1 },
  atan2: { op: Op.FN_ATAN2, minArgs: 2, maxArgs: 2 },
  hypot: { op: Op.FN_HYPOT, minArgs: 2, maxArgs: 2 },
  min: { op: Op.FN_MIN, minArgs: 2, maxArgs: 16 },
  max: { op: Op.FN_MAX, minArgs: 2, maxArgs: 16 },
  clamp: { op: Op.FN_CLAMP, minArgs: 3, maxArgs: 3 },
  log10: { op: Op.FN_LOG10, minArgs: 1, maxArgs: 1 },
  exp: { op: Op.FN_EXP, minArgs: 1, maxArgs: 1 },
};

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

const enum TokenKind {
  Number = 0,
  Ident = 1,
  Plus = 2,
  Minus = 3,
  Star = 4,
  Slash = 5,
  Percent = 6,
  Caret = 7,
  LParen = 8,
  RParen = 9,
  Comma = 10,
  Eof = 11,
}

interface Token {
  kind: TokenKind;
  text: string;
  numValue: number;
  pos: number;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  const len = expr.length;
  let i = 0;

  while (i < len) {
    const ch = expr.charCodeAt(i);
    // Skip whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }

    // Number literal (including .5 and scientific notation 1e-3)
    if (isDigit(ch) || (ch === 46 && i + 1 < len && isDigit(expr.charCodeAt(i + 1)))) {
      const start = i;
      while (i < len && isDigit(expr.charCodeAt(i))) i++;
      if (i < len && expr.charCodeAt(i) === 46) {
        i++;
        while (i < len && isDigit(expr.charCodeAt(i))) i++;
      }
      if (i < len && (expr.charCodeAt(i) === 101 || expr.charCodeAt(i) === 69)) {
        const expPos = i;
        i++;
        if (i < len && (expr.charCodeAt(i) === 43 || expr.charCodeAt(i) === 45)) {
          i++;
        }
        if (i < len && isDigit(expr.charCodeAt(i))) {
          while (i < len && isDigit(expr.charCodeAt(i))) i++;
        } else {
          i = expPos;
        }
      }
      const text = expr.slice(start, i);
      const val = Number(text);
      if (!Number.isFinite(val)) {
        throw new Error(`无效数字字面量 / Invalid number "${text}" at column ${start + 1}`);
      }
      tokens.push({ kind: TokenKind.Number, text, numValue: val, pos: start });
      continue;
    }

    // Identifier / channel / alias / ELF symbol (supports dotted names like motor.iq)
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len) {
        const c = expr.charCodeAt(i);
        if (isIdentPart(c)) {
          i++;
        } else if (c === 46 && i + 1 < len && isIdentStart(expr.charCodeAt(i + 1))) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: TokenKind.Ident, text: expr.slice(start, i), numValue: 0, pos: start });
      continue;
    }

    switch (ch) {
      case 43: // +
        tokens.push({ kind: TokenKind.Plus, text: '+', numValue: 0, pos: i++ });
        break;
      case 45: // -
        tokens.push({ kind: TokenKind.Minus, text: '-', numValue: 0, pos: i++ });
        break;
      case 42: // *
        tokens.push({ kind: TokenKind.Star, text: '*', numValue: 0, pos: i++ });
        break;
      case 47: // /
        tokens.push({ kind: TokenKind.Slash, text: '/', numValue: 0, pos: i++ });
        break;
      case 37: // %
        tokens.push({ kind: TokenKind.Percent, text: '%', numValue: 0, pos: i++ });
        break;
      case 94: // ^
        tokens.push({ kind: TokenKind.Caret, text: '^', numValue: 0, pos: i++ });
        break;
      case 40: // (
        tokens.push({ kind: TokenKind.LParen, text: '(', numValue: 0, pos: i++ });
        break;
      case 41: // )
        tokens.push({ kind: TokenKind.RParen, text: ')', numValue: 0, pos: i++ });
        break;
      case 44: // ,
        tokens.push({ kind: TokenKind.Comma, text: ',', numValue: 0, pos: i++ });
        break;
      default:
        throw new Error(`非法字符 / Unexpected character "${expr[i]}" at column ${i + 1}`);
    }
  }

  tokens.push({ kind: TokenKind.Eof, text: '', numValue: 0, pos: len });
  return tokens;
}

// ---------------------------------------------------------------------------
// Recursive Descent Parser -> Flat RPN Program
// ---------------------------------------------------------------------------

interface IdentResolution {
  kind: 'phys' | 'virt' | 'const' | 'pending' | 'error';
  index?: number;
  virtId?: string;
  value?: number;
  message?: string;
}

interface ParsedProgram {
  ops: Int32Array;
  operands: Float64Array;
  physDeps: number[];
  virtDeps: string[];
  pendingReason?: string;
  maxStackDepth: number;
}

const CH_REGEX = /^ch(\d+)$/i;

class Parser {
  private readonly tokens: Token[];
  private pos = 0;
  private readonly ops: number[] = [];
  private readonly operands: number[] = [];
  private readonly physDepsSet = new Set<number>();
  private readonly virtDepsSet = new Set<string>();
  private readonly resolveIdent: (ident: string) => IdentResolution;
  private pendingReason?: string;
  private stackDepth = 0;
  private maxStackDepth = 0;

  constructor(tokens: Token[], resolveIdent: (ident: string) => IdentResolution) {
    this.tokens = tokens;
    this.resolveIdent = resolveIdent;
  }

  parse(): ParsedProgram {
    if (this.peek().kind === TokenKind.Eof) {
      throw new Error('表达式不能为空 / Expression cannot be empty');
    }
    this.parseAdditive();
    if (this.peek().kind !== TokenKind.Eof) {
      const tok = this.peek();
      throw new Error(`意外的符号 / Unexpected token "${tok.text}" at column ${tok.pos + 1}`);
    }
    return {
      ops: Int32Array.from(this.ops),
      operands: Float64Array.from(this.operands),
      physDeps: Array.from(this.physDepsSet),
      virtDeps: Array.from(this.virtDepsSet),
      pendingReason: this.pendingReason,
      maxStackDepth: this.maxStackDepth,
    };
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  private emit(op: Op, operand = 0, stackDelta = 0): void {
    this.ops.push(op);
    this.operands.push(operand);
    this.stackDepth += stackDelta;
    if (this.stackDepth > this.maxStackDepth) {
      this.maxStackDepth = this.stackDepth;
    }
    if (this.maxStackDepth > EVAL_STACK_CAPACITY) {
      throw new Error(`表达式嵌套过深（栈深度超过 ${EVAL_STACK_CAPACITY}） / Expression stack overflow`);
    }
  }

  // additive := multiplicative (('+' | '-') multiplicative)*
  private parseAdditive(): void {
    this.parseMultiplicative();
    while (true) {
      const k = this.peek().kind;
      if (k === TokenKind.Plus) {
        this.consume();
        this.parseMultiplicative();
        this.emit(Op.ADD, 0, -1);
      } else if (k === TokenKind.Minus) {
        this.consume();
        this.parseMultiplicative();
        this.emit(Op.SUB, 0, -1);
      } else {
        break;
      }
    }
  }

  // multiplicative := unary (('*' | '/' | '%') unary)*
  private parseMultiplicative(): void {
    this.parseUnary();
    while (true) {
      const k = this.peek().kind;
      if (k === TokenKind.Star) {
        this.consume();
        this.parseUnary();
        this.emit(Op.MUL, 0, -1);
      } else if (k === TokenKind.Slash) {
        this.consume();
        this.parseUnary();
        this.emit(Op.DIV, 0, -1);
      } else if (k === TokenKind.Percent) {
        this.consume();
        this.parseUnary();
        this.emit(Op.MOD, 0, -1);
      } else {
        break;
      }
    }
  }

  // unary := ('+' | '-') unary | power
  // Standard math precedence: -2^2 === -(2^2) === -4, while 2^-3 === 2^(-3) === 0.125
  private parseUnary(): void {
    const k = this.peek().kind;
    if (k === TokenKind.Plus) {
      this.consume();
      this.parseUnary();
    } else if (k === TokenKind.Minus) {
      this.consume();
      this.parseUnary();
      this.emit(Op.NEG, 0, 0);
    } else {
      this.parsePower();
    }
  }

  // power := primary ('^' unary)?  (right-associative)
  private parsePower(): void {
    this.parsePrimary();
    if (this.peek().kind === TokenKind.Caret) {
      this.consume();
      this.parseUnary();
      this.emit(Op.POW, 0, -1);
    }
  }

  // primary := number | '(' additive ')' | ident '(' args? ')' | ident
  private parsePrimary(): void {
    const tok = this.peek();

    if (tok.kind === TokenKind.Number) {
      this.consume();
      this.emit(Op.PUSH_CONST, tok.numValue, 1);
      return;
    }

    if (tok.kind === TokenKind.LParen) {
      this.consume();
      this.parseAdditive();
      if (this.peek().kind !== TokenKind.RParen) {
        throw new Error(`缺少右括号 ')' / Missing closing parenthesis ')' at column ${this.peek().pos + 1}`);
      }
      this.consume();
      return;
    }

    if (tok.kind === TokenKind.Ident) {
      this.consume();
      if (this.peek().kind === TokenKind.LParen) {
        this.parseFunctionCall(tok);
        return;
      }

      const resolved = this.resolveIdent(tok.text);
      if (resolved.kind === 'const') {
        this.emit(Op.PUSH_CONST, resolved.value!, 1);
        return;
      }
      if (resolved.kind === 'phys') {
        this.physDepsSet.add(resolved.index!);
        this.emit(Op.PUSH_PHYS, resolved.index!, 1);
        return;
      }
      if (resolved.kind === 'virt') {
        this.virtDepsSet.add(resolved.virtId!);
        // Placeholder operand; patched to exact execution slot after topological sort
        this.emit(Op.PUSH_VIRT_SLOT, -1, 1);
        return;
      }
      if (resolved.kind === 'pending') {
        if (!this.pendingReason) {
          this.pendingReason = resolved.message;
        }
        this.emit(Op.PUSH_CONST, Number.NaN, 1);
        return;
      }
      throw new Error(resolved.message || `未知标识符 / Unknown identifier "${tok.text}"`);
    }

    throw new Error(`意外的符号 / Unexpected token "${tok.text || 'EOF'}" at column ${tok.pos + 1}`);
  }

  private parseFunctionCall(fnTok: Token): void {
    const fnName = fnTok.text.toLowerCase();
    const spec = BUILTIN_FUNCTIONS[fnName];
    if (!spec) {
      throw new Error(`不支持的函数 / Unsupported function "${fnTok.text}" at column ${fnTok.pos + 1}`);
    }

    this.consume(); // consume '('
    let argCount = 0;
    if (this.peek().kind !== TokenKind.RParen) {
      while (true) {
        this.parseAdditive();
        argCount++;
        if (this.peek().kind === TokenKind.Comma) {
          this.consume();
        } else {
          break;
        }
      }
    }

    if (this.peek().kind !== TokenKind.RParen) {
      throw new Error(`函数 ${fnTok.text} 缺少右括号 ')' / Missing ')' in call to ${fnTok.text}`);
    }
    this.consume();

    if (argCount < spec.minArgs || argCount > spec.maxArgs) {
      const rangeStr =
        spec.minArgs === spec.maxArgs ? `${spec.minArgs}` : `${spec.minArgs}-${spec.maxArgs}`;
      throw new Error(
        `函数 ${fnTok.text} 需要 ${rangeStr} 个参数，实际传入 ${argCount} 个 / Function ${fnTok.text} expects ${rangeStr} args, got ${argCount}`
      );
    }

    if ((spec.op === Op.FN_MIN || spec.op === Op.FN_MAX) && argCount > 2) {
      // Fold variadic min/max into pairwise RPN instructions
      for (let i = 1; i < argCount; i++) {
        this.emit(spec.op, 0, -1);
      }
      return;
    }

    this.emit(spec.op, 0, 1 - argCount);
  }
}

// ---------------------------------------------------------------------------
// RPN Runtime Evaluator (Zero GC)
// ---------------------------------------------------------------------------

function makeEvaluator(
  ops: Int32Array,
  operands: Float64Array,
  selfVirtSlot: number
): (getValue: (ch: number) => number, outIndex?: number) => number {
  const len = ops.length;
  return (getValue: (ch: number) => number, outIndex = -1): number => {
    const stack = SHARED_STACK;
    let sp = 0;
    const baseVirtCol = outIndex >= 0 && selfVirtSlot >= 0 ? outIndex - selfVirtSlot : 0;

    for (let i = 0; i < len; i++) {
      const op = ops[i];
      switch (op) {
        case Op.PUSH_CONST:
          stack[sp++] = operands[i];
          break;
        case Op.PUSH_PHYS:
          stack[sp++] = getValue(operands[i]);
          break;
        case Op.PUSH_VIRT_SLOT:
          stack[sp++] = getValue(baseVirtCol + operands[i]);
          break;
        case Op.ADD: {
          const b = stack[--sp];
          stack[sp - 1] += b;
          break;
        }
        case Op.SUB: {
          const b = stack[--sp];
          stack[sp - 1] -= b;
          break;
        }
        case Op.MUL: {
          const b = stack[--sp];
          stack[sp - 1] *= b;
          break;
        }
        case Op.DIV: {
          const b = stack[--sp];
          stack[sp - 1] = b === 0 ? Number.NaN : stack[sp - 1] / b;
          break;
        }
        case Op.MOD: {
          const b = stack[--sp];
          stack[sp - 1] = b === 0 ? Number.NaN : stack[sp - 1] % b;
          break;
        }
        case Op.POW: {
          const b = stack[--sp];
          stack[sp - 1] = Math.pow(stack[sp - 1], b);
          break;
        }
        case Op.NEG:
          stack[sp - 1] = -stack[sp - 1];
          break;
        case Op.FN_ABS:
          stack[sp - 1] = Math.abs(stack[sp - 1]);
          break;
        case Op.FN_SQRT: {
          const x = stack[sp - 1];
          stack[sp - 1] = x < 0 ? Number.NaN : Math.sqrt(x);
          break;
        }
        case Op.FN_SIN:
          stack[sp - 1] = Math.sin(stack[sp - 1]);
          break;
        case Op.FN_COS:
          stack[sp - 1] = Math.cos(stack[sp - 1]);
          break;
        case Op.FN_TAN:
          stack[sp - 1] = Math.tan(stack[sp - 1]);
          break;
        case Op.FN_ATAN2: {
          const x = stack[--sp];
          stack[sp - 1] = Math.atan2(stack[sp - 1], x);
          break;
        }
        case Op.FN_HYPOT: {
          const b = stack[--sp];
          stack[sp - 1] = Math.hypot(stack[sp - 1], b);
          break;
        }
        case Op.FN_MIN: {
          const b = stack[--sp];
          const a = stack[sp - 1];
          stack[sp - 1] = Number.isNaN(a) || Number.isNaN(b) ? Number.NaN : a < b ? a : b;
          break;
        }
        case Op.FN_MAX: {
          const b = stack[--sp];
          const a = stack[sp - 1];
          stack[sp - 1] = Number.isNaN(a) || Number.isNaN(b) ? Number.NaN : a > b ? a : b;
          break;
        }
        case Op.FN_CLAMP: {
          const hi = stack[--sp];
          const lo = stack[--sp];
          const x = stack[sp - 1];
          stack[sp - 1] = Number.isNaN(x) || Number.isNaN(lo) || Number.isNaN(hi)
            ? Number.NaN
            : x < lo
              ? lo
              : x > hi
                ? hi
                : x;
          break;
        }
        case Op.FN_LOG10: {
          const x = stack[sp - 1];
          stack[sp - 1] = x <= 0 ? Number.NaN : Math.log10(x);
          break;
        }
        case Op.FN_EXP:
          stack[sp - 1] = Math.exp(stack[sp - 1]);
          break;
      }
    }

    return sp > 0 ? stack[0] : Number.NaN;
  };
}

const NAN_EVALUATOR = (): number => Number.NaN;

// ---------------------------------------------------------------------------
// Batch Compiler with DAG Topological Sort & Cycle Detection
// ---------------------------------------------------------------------------

interface DraftEntry {
  def: VirtualChannelDef;
  enabled: boolean;
  status: VirtualChannelStatus;
  ops?: Int32Array;
  operands?: Float64Array;
  /** Virtual dependency IDs matching each PUSH_VIRT_SLOT opcode in emission order. */
  virtSlotIds: string[];
  physDeps: number[];
  virtDeps: string[];
  error?: string;
  slotIndex: number;
}

export class VirtualChannelBatchCompiler {
  static compile(
    defs: ReadonlyArray<VirtualChannelDef>,
    context: VirtualChannelBatchCompileContext
  ): VirtualChannelBatchCompileResult {
    const pCount = Math.max(0, Math.floor(context.physicalChannelCount));
    const aliasMap = new Map<string, number>();
    if (context.channelNames) {
      for (let i = 0; i < context.channelNames.length; i++) {
        const name = context.channelNames[i];
        if (name && !aliasMap.has(name)) {
          aliasMap.set(name, i);
        }
      }
    }

    const virtIdMap = new Map<string, string>(); // lowercase id -> canonical id
    for (const def of defs) {
      virtIdMap.set(def.id.toLowerCase(), def.id);
    }

    // Phase 1: Parse every expression and resolve identifiers
    const entries: DraftEntry[] = [];
    const entryById = new Map<string, DraftEntry>();

    for (const def of defs) {
      const enabled = def.enabled !== false;
      const virtSlotIds: string[] = [];

      const entry: DraftEntry = {
        def,
        enabled,
        status: enabled ? 'ready' : 'pending',
        virtSlotIds,
        physDeps: [],
        virtDeps: [],
        slotIndex: -1,
      };
      entries.push(entry);
      entryById.set(def.id, entry);

      if (!enabled) {
        entry.error = '已禁用 / Disabled';
        continue;
      }

      try {
        const tokens = tokenize(def.expression);
        const parser = new Parser(tokens, (ident): IdentResolution => {
          // 1) 1-based channel reference: ch1, ch2, ... (case-insensitive)
          const chMatch = CH_REGEX.exec(ident);
          if (chMatch) {
            const chNum = Number(chMatch[1]);
            if (!Number.isInteger(chNum) || chNum < 1) {
              return {
                kind: 'error',
                message: `通道编号必须 >= 1 / Channel index must be >= 1: "${ident}"`,
              };
            }
            if (pCount === 0) {
              return {
                kind: 'pending',
                message: `等待物理通道接入（offline pending） / Waiting for physical channels`,
              };
            }
            if (chNum > pCount) {
              return {
                kind: 'pending',
                message: `等待通道 ${ident.toUpperCase()}（当前仅 ${pCount} 路物理通道） / Waiting for ${ident.toUpperCase()} (${pCount} physical channels active)`,
              };
            }
            return { kind: 'phys', index: chNum - 1 };
          }

          // 2) Virtual channel ID reference (case-insensitive exact match)
          const canonicalVirt = virtIdMap.get(ident.toLowerCase());
          if (canonicalVirt !== undefined) {
            virtSlotIds.push(canonicalVirt);
            return { kind: 'virt', virtId: canonicalVirt };
          }

          // 3) Exact channel alias / ELF symbol match
          const aliasIdx = aliasMap.get(ident);
          if (aliasIdx !== undefined) {
            if (pCount === 0) {
              return {
                kind: 'pending',
                message: `等待物理通道 "${ident}" 接入 / Waiting for physical channel "${ident}"`,
              };
            }
            if (aliasIdx >= pCount) {
              return {
                kind: 'pending',
                message: `等待通道 "${ident}"（下标 ${aliasIdx + 1} > ${pCount}） / Waiting for "${ident}"`,
              };
            }
            return { kind: 'phys', index: aliasIdx };
          }

          // 4) Built-in constants (pi, e)
          const constVal = BUILTIN_CONSTANTS[ident.toLowerCase()];
          if (constVal !== undefined) {
            return { kind: 'const', value: constVal };
          }

          return {
            kind: 'error',
            message: `未知通道或符号 / Unknown channel or symbol "${ident}"`,
          };
        });

        const parsed = parser.parse();
        entry.ops = parsed.ops;
        entry.operands = parsed.operands;
        entry.physDeps = parsed.physDeps;
        entry.virtDeps = parsed.virtDeps;
        if (parsed.pendingReason) {
          entry.status = 'pending';
          entry.error = parsed.pendingReason;
        }
      } catch (err) {
        entry.status = 'error';
        entry.error = err instanceof Error ? err.message : String(err);
      }
    }

    // Phase 2: DAG Cycle Detection & Topological Sort (DFS 3-color)
    // 0 = unvisited, 1 = visiting, 2 = visited
    const state = new Map<string, number>();
    const topo: DraftEntry[] = [];
    const stackPath: string[] = [];
    let hasCycle = false;

    const visit = (entry: DraftEntry): void => {
      const id = entry.def.id;
      const curState = state.get(id) ?? 0;
      if (curState === 2) return;
      if (curState === 1) {
        hasCycle = true;
        const cycleStart = stackPath.indexOf(id);
        const cycleNodes = cycleStart >= 0 ? stackPath.slice(cycleStart).concat(id) : [id, id];
        const msg = `检测到循环依赖 / Circular dependency detected: ${cycleNodes.join(' -> ')}`;
        for (const nid of cycleNodes) {
          const target = entryById.get(nid);
          if (target && target.status !== 'error') {
            target.status = 'error';
            target.error = msg;
          }
        }
        return;
      }

      state.set(id, 1);
      stackPath.push(id);

      for (const depId of entry.virtDeps) {
        const dep = entryById.get(depId);
        if (!dep) continue;
        visit(dep);
        if (dep.status === 'error' && entry.status !== 'error') {
          entry.status = 'error';
          entry.error =
            dep.error && dep.error.includes('Circular dependency')
              ? dep.error
              : `依赖通道 "${depId}" 编译失败 / Dependency "${depId}" has error: ${dep.error ?? 'unknown'}`;
        } else if (dep.status === 'pending' && entry.status === 'ready') {
          entry.status = 'pending';
          entry.error = `等待依赖通道 "${depId}" 就绪 / Waiting for dependency "${depId}"`;
        }
      }

      stackPath.pop();
      state.set(id, 2);
      topo.push(entry);
    };

    for (const entry of entries) {
      if (entry.enabled) {
        visit(entry);
      }
    }

    // Phase 3: Assign virtual execution slots & patch PUSH_VIRT_SLOT operands
    const executionEntries: DraftEntry[] = [];
    for (const entry of topo) {
      if (entry.status === 'ready' && entry.ops && entry.operands) {
        entry.slotIndex = executionEntries.length;
        executionEntries.push(entry);
      }
    }

    const compiledById = new Map<string, CompiledVirtualChannel>();
    const executionOrder: CompiledVirtualChannel[] = [];
    const evaluators: Array<(getValue: (ch: number) => number, outIndex: number) => number> = [];

    for (const entry of executionEntries) {
      const ops = entry.ops!;
      const operands = new Float64Array(entry.operands!);
      let virtPtr = 0;
      for (let i = 0; i < ops.length; i++) {
        if (ops[i] === Op.PUSH_VIRT_SLOT) {
          const depId = entry.virtSlotIds[virtPtr++];
          const depEntry = entryById.get(depId);
          operands[i] = depEntry ? depEntry.slotIndex : -1;
        }
      }

      const selfSlot = entry.slotIndex;
      const evalFn = makeEvaluator(ops, operands, selfSlot);
      const compiled: CompiledVirtualChannel = {
        id: entry.def.id,
        name: entry.def.name,
        expression: entry.def.expression,
        status: 'ready',
        columnIndex: pCount + selfSlot,
        virtualSlotIndex: selfSlot,
        physicalDependencies: entry.physDeps,
        virtualDependencies: entry.virtDeps,
        evaluate: evalFn,
      };
      compiledById.set(entry.def.id, compiled);
      executionOrder.push(compiled);
      evaluators.push((getValue, outIndex) => evalFn(getValue, outIndex));
    }

    const errors: Array<{ id: string; message: string }> = [];
    let pendingCount = 0;
    const channels: CompiledVirtualChannel[] = entries.map((entry) => {
      const ready = compiledById.get(entry.def.id);
      if (ready) return ready;

      if (entry.status === 'pending') {
        pendingCount++;
      } else {
        errors.push({ id: entry.def.id, message: entry.error ?? 'Unknown compilation error' });
      }
      return {
        id: entry.def.id,
        name: entry.def.name,
        expression: entry.def.expression,
        status: entry.status,
        columnIndex: -1,
        virtualSlotIndex: -1,
        physicalDependencies: entry.physDeps,
        virtualDependencies: entry.virtDeps,
        error: entry.error,
        evaluate: NAN_EVALUATOR,
      };
    });

    return {
      channels,
      executionOrder,
      evaluators,
      errors,
      hasCycle,
      pendingCount,
    };
  }
}
