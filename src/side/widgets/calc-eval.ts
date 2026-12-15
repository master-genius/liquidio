/**
 * 计算器求值器：自写 tokenizer + 递归下降，禁用 eval。
 *
 * 支持：
 *   · 数、+ − × ÷ ^ % ( )、一元负号、阶乘 !（仅非负整数）、隐式乘法（2π / 2(3+4)）
 *   · 常量：pi / π、e、tau / τ、phi / φ
 *   · 函数：sin cos tan asin acos atan sinh cosh tanh
 *           log（以 10 为底）、ln（自然对数）、log2、sqrt、cbrt、abs、exp、floor、ceil、round
 *   · 角度模式：rad / deg（作用于三角函数与反三角函数）
 * 出错抛 CalcError（中文消息），调用方只在「完整表达式」时展示结果。
 */

export class CalcError extends Error {}

export const CALC_CONSTS: Array<{ name: string; value: number }> = [
  { name: "pi", value: Math.PI },
  { name: "π", value: Math.PI },
  { name: "e", value: Math.E },
  { name: "tau", value: Math.PI * 2 },
  { name: "τ", value: Math.PI * 2 },
  { name: "phi", value: (1 + Math.sqrt(5)) / 2 },
  { name: "φ", value: (1 + Math.sqrt(5)) / 2 },
];

export const CALC_FUNCS = [
  "sin", "cos", "tan", "asin", "acos", "atan",
  "sinh", "cosh", "tanh",
  "log", "ln", "log2", "sqrt", "cbrt", "abs", "exp", "floor", "ceil", "round",
];

type Tok =
  | { k: "num"; v: number }
  | { k: "name"; v: string }
  | { k: "op"; v: string };

const isDigit = (c: string) => c >= "0" && c <= "9";
const isAlpha = (c: string) => /[a-zA-Zπτφ]/.test(c);

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\n" || c === ",") { i++; continue; }
    if (isDigit(c) || (c === "." && isDigit(src[i + 1] ?? ""))) {
      let j = i;
      while (j < n && (isDigit(src[j]) || src[j] === ".")) j++;
      // 科学计数法 1e-3 / 2.5E+6
      if (j < n && (src[j] === "e" || src[j] === "E")) {
        const save = j;
        j++;
        if (j < n && (src[j] === "+" || src[j] === "-")) j++;
        if (j < n && isDigit(src[j])) {
          while (j < n && isDigit(src[j])) j++;
        } else {
          j = save;
        }
      }
      const v = Number(src.slice(i, j));
      if (!Number.isFinite(v)) throw new CalcError("数字超出范围");
      out.push({ k: "num", v });
      i = j;
      continue;
    }
    if (isAlpha(c)) {
      let j = i;
      while (j < n && isAlpha(src[j])) j++;
      out.push({ k: "name", v: src.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if ("+-*/^%()!".includes(c)) {
      out.push({ k: "op", v: c });
      i++;
      continue;
    }
    if (c === "×") { out.push({ k: "op", v: "*" }); i++; continue; }
    if (c === "÷") { out.push({ k: "op", v: "/" }); i++; continue; }
    if (c === "−") { out.push({ k: "op", v: "-" }); i++; continue; }
    throw new CalcError(`无法识别的字符: ${c}`);
  }
  return out;
}

const D2R = Math.PI / 180;

class Parser {
  private i = 0;
  constructor(private toks: Tok[], private deg: boolean) {}

  private peek(): Tok | undefined { return this.toks[this.i]; }
  private eatOp(v: string): boolean {
    const t = this.peek();
    if (t && t.k === "op" && t.v === v) { this.i++; return true; }
    return false;
  }

  parse(): number {
    const v = this.expr();
    if (this.i < this.toks.length) throw new CalcError("表达式有剩余内容");
    if (!Number.isFinite(v)) {
      if (Number.isNaN(v)) throw new CalcError("结果未定义（NaN）");
      throw new CalcError("结果溢出");
    }
    return v;
  }

  private expr(): number {
    let v = this.term();
    for (;;) {
      if (this.eatOp("+")) v += this.term();
      else if (this.eatOp("-")) v -= this.term();
      else return v;
    }
  }

  private term(): number {
    let v = this.unary();
    for (;;) {
      if (this.eatOp("*")) v *= this.unary();
      else if (this.eatOp("/")) {
        const d = this.unary();
        v = v / d;
      } else return v;
    }
  }

  private unary(): number {
    if (this.eatOp("-")) return -this.unary();
    if (this.eatOp("+")) return this.unary();
    return this.postfix();
  }

  /** 后缀：! 与 %（百分号：x% = x/100；与后随运算按普通乘除） */
  private postfix(): number {
    let v = this.power();
    for (;;) {
      if (this.eatOp("!")) {
        v = factorial(v);
      } else if (this.eatOp("%")) {
        v = v / 100;
      } else return v;
    }
  }

  /** 幂：右结合；指数本身走 unary（允许 2^-3） */
  private power(): number {
    const base = this.atom();
    if (this.eatOp("^")) {
      const exp = this.unary();
      return Math.pow(base, exp);
    }
    return base;
  }

  private atom(): number {
    const t = this.peek();
    if (!t) throw new CalcError("表达式不完整");
    if (t.k === "num") {
      this.i++;
      // 隐式乘法：2π / 2(3) / 2sin(x) —— 数字后面紧跟 name 或 (
      return this.implicitRest(t.v);
    }
    if (t.k === "name") {
      this.i++;
      const name = t.v;
      const fn = CALC_FUNCS.includes(name);
      const paren = this.peek();
      if (fn) {
        if (paren && paren.k === "op" && paren.v === "(") {
          this.i++;
          const arg = this.expr();
          if (!this.eatOp(")")) throw new CalcError("缺少右括号");
          return this.implicitRest(this.applyFn(name, arg));
        }
        // 无括号函数调用：sin 30 → sin(30)（只吃一个 atom）
        const arg = this.power();
        return this.implicitRest(this.applyFn(name, arg));
      }
      const c = this.constVal(name);
      if (c === null) throw new CalcError(`未知的标识符: ${name}`);
      return this.implicitRest(c);
    }
    if (t.k === "op" && t.v === "(") {
      this.i++;
      const v = this.expr();
      if (!this.eatOp(")")) throw new CalcError("缺少右括号");
      return this.implicitRest(v);
    }
    throw new CalcError("表达式不完整");
  }

  /** 隐式乘法：当前值 x 后面直接跟 name 或 ( ⇒ 视为 x * (...)，只乘下一个 atom */
  private implicitRest(v: number): number {
    const t = this.peek();
    if (!t) return v;
    if (t.k === "name") {
      // 只接 name（常量/函数调用）—— 递归从 atom 的 name 分支走
      return v * this.atom();
    }
    if (t.k === "op" && t.v === "(") {
      return v * this.atom();
    }
    return v;
  }

  private constVal(name: string): number | null {
    const c = CALC_CONSTS.find((x) => x.name === name);
    return c ? c.value : null;
  }

  private applyFn(name: string, x: number): number {
    const toRad = (a: number) => (this.deg ? a * D2R : a);
    const fromRad = (a: number) => (this.deg ? a / D2R : a);
    switch (name) {
      case "sin": return Math.sin(toRad(x));
      case "cos": return Math.cos(toRad(x));
      case "tan": return Math.tan(toRad(x));
      case "asin": return fromRad(Math.asin(x));
      case "acos": return fromRad(Math.acos(x));
      case "atan": return fromRad(Math.atan(x));
      case "sinh": return Math.sinh(x);
      case "cosh": return Math.cosh(x);
      case "tanh": return Math.tanh(x);
      case "log": return Math.log10(x);
      case "ln": return Math.log(x);
      case "log2": return Math.log2(x);
      case "sqrt": return Math.sqrt(x);
      case "cbrt": return Math.cbrt(x);
      case "abs": return Math.abs(x);
      case "exp": return Math.exp(x);
      case "floor": return Math.floor(x);
      case "ceil": return Math.ceil(x);
      case "round": return Math.round(x);
      default: throw new CalcError(`未知函数: ${name}`);
    }
  }
}

function factorial(x: number): number {
  if (!Number.isInteger(x) || x < 0) throw new CalcError("阶乘只支持非负整数");
  if (x > 170) throw new CalcError("阶乘参数过大");
  let r = 1;
  for (let i = 2; i <= x; i++) r *= i;
  return r;
}

/** 是否「看起来完整」：括号配平、末尾不是运算符。用于实时结果行的静默判定 */
export function looksIncomplete(src: string): boolean {
  const t = src.trim();
  if (!t) return true;
  let depth = 0;
  for (const c of t) {
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth < 0) return true; }
  }
  if (depth !== 0) return true;
  return /[+\-*/^(!]$/.test(t);
}

export interface CalcEvalResult {
  ok: boolean;
  value?: number;
  error?: string;
}

/** 求值入口。deg=true 时三角函数按角度计算。 */
export function evalCalc(src: string, deg: boolean): CalcEvalResult {
  try {
    const toks = tokenize(src);
    if (toks.length === 0) return { ok: false, error: "空表达式" };
    const v = new Parser(toks, deg).parse();
    return { ok: true, value: v };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 格式化结果：12 位有效数字，去尾零；过大/过小转科学计数法 */
export function formatCalc(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return "0";
  const abs = Math.abs(v);
  if (abs >= 1e12 || abs < 1e-9) return v.toExponential(6).replace(/\.?0+e/, "e");
  let s = Number(v.toPrecision(12)).toString();
  if (s.includes("e")) return s;
  return s;
}
