/**
 * 计算器（侧栏叶子组件）。
 * 结构：表达式输入框 + RAD/DEG 开关 → 实时结果行 → 函数条 → 数字/运算符键盘 → 可折叠历史。
 * 自写求值器（calc-eval.ts），禁用 eval；Enter 求值并记历史，Esc 清空，↑ 回填上一条。
 */

import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { evalCalc, formatCalc, looksIncomplete } from "./calc-eval";

const HISTORY_MAX = 10;

const KEYS: string[][] = [
  ["7", "8", "9", "÷", "("],
  ["4", "5", "6", "×", ")"],
  ["1", "2", "3", "−", "^"],
  ["0", ".", "%", "+", "!"],
];

export function mountCalc(host: HTMLElement, _ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-calc";

  const top = document.createElement("div");
  top.className = "sp-calc-top";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "sp-calc-input";
  input.placeholder = "输入表达式，Enter 求值";
  input.spellcheck = false;
  const angleBtn = document.createElement("button");
  angleBtn.type = "button";
  angleBtn.className = "sp-calc-angle";
  angleBtn.title = "三角函数角度模式";
  let deg = false;
  const renderAngle = () => (angleBtn.textContent = deg ? "DEG" : "RAD");
  angleBtn.addEventListener("click", () => { deg = !deg; renderAngle(); refreshResult(); });
  renderAngle();
  top.append(input, angleBtn);

  const result = document.createElement("div");
  result.className = "sp-calc-result";

  const fnBar = document.createElement("div");
  fnBar.className = "sp-calc-fns";
  const keypad = document.createElement("div");
  keypad.className = "sp-calc-keys";

  const histToggle = document.createElement("button");
  histToggle.type = "button";
  histToggle.className = "sp-calc-hist-toggle";
  histToggle.textContent = "历史 ▾";
  const hist = document.createElement("div");
  hist.className = "sp-calc-hist";
  hist.hidden = true;

  root.append(top, result, fnBar, keypad, histToggle, hist);
  host.appendChild(root);

  let history: Array<{ expr: string; out: string }> = [];

  const insert = (text: string) => {
    const s = input.selectionStart ?? input.value.length;
    const e = input.selectionEnd ?? input.value.length;
    input.value = input.value.slice(0, s) + text + input.value.slice(e);
    const pos = s + text.length;
    input.setSelectionRange(pos, pos);
    input.focus();
    refreshResult();
  };

  const refreshResult = () => {
    const v = input.value;
    if (looksIncomplete(v)) {
      result.textContent = "";
      result.classList.remove("error");
      return;
    }
    const r = evalCalc(v, deg);
    if (r.ok && r.value !== undefined) {
      result.textContent = `= ${formatCalc(r.value)}`;
      result.classList.remove("error");
    } else {
      result.textContent = r.error ?? "";
      result.classList.add("error");
    }
  };

  const renderHistory = () => {
    hist.textContent = "";
    if (history.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sp-calc-hist-empty";
      empty.textContent = "暂无历史";
      hist.appendChild(empty);
      return;
    }
    for (const h of history) {
      const row = document.createElement("div");
      row.className = "sp-calc-hist-row";
      const main = document.createElement("button");
      main.type = "button";
      main.className = "sp-calc-hist-main";
      main.title = "点击回填表达式";
      const ex = document.createElement("span");
      ex.className = "sp-calc-hist-expr";
      ex.textContent = h.expr;
      const ou = document.createElement("span");
      ou.className = "sp-calc-hist-out";
      ou.textContent = `= ${h.out}`;
      main.append(ex, ou);
      main.addEventListener("click", () => {
        input.value = h.out;
        input.focus();
        refreshResult();
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "sp-calc-hist-del";
      del.title = "删除此条历史";
      del.textContent = "×";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        const i = history.indexOf(h);
        if (i >= 0) history.splice(i, 1);
        renderHistory();
      });
      row.append(main, del);
      hist.appendChild(row);
    }
  };

  const commit = () => {
    const v = input.value.trim();
    if (!v) return;
    const r = evalCalc(v, deg);
    if (!r.ok || r.value === undefined) {
      result.textContent = r.error ?? "无法求值";
      result.classList.add("error");
      return;
    }
    const out = formatCalc(r.value);
    history = [{ expr: v, out }, ...history].slice(0, HISTORY_MAX);
    renderHistory();
    input.value = out;
    input.select();
    refreshResult();
  };

  for (const rowKeys of KEYS) {
    const row = document.createElement("div");
    row.className = "sp-calc-row";
    for (const k of rowKeys) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sp-calc-key";
      b.textContent = k;
      b.addEventListener("click", () => {
        if (k === "−") insert("-");
        else if (k === "×") insert("*");
        else if (k === "÷") insert("/");
        else insert(k);
      });
      row.appendChild(b);
    }
    keypad.appendChild(row);
  }

  const fnRow = document.createElement("div");
  fnRow.className = "sp-calc-row";
  const fnDisplay: Array<[string, string]> = [
    ["sin(", "sin("], ["cos(", "cos("], ["tan(", "tan("], ["ln(", "ln("], ["log(", "log("],
  ];
  for (const [label, ins] of fnDisplay) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sp-calc-key";
    b.textContent = label.replace("(", "");
    b.addEventListener("click", () => insert(ins));
    fnRow.appendChild(b);
  }
  fnBar.appendChild(fnRow);

  // 第二行快捷：π / e / √ / ^ / ⌫ / 清空
  const fnRow2 = document.createElement("div");
  fnRow2.className = "sp-calc-row";
  const extra: Array<[string, () => void, string?]> = [
    ["π", () => insert("π")],
    ["e", () => insert("e")],
    ["√", () => insert("sqrt(")],
    ["x²", () => insert("^2")],
    ["⌫", () => {
      const s = input.selectionStart ?? input.value.length;
      if (s > 0) {
        input.value = input.value.slice(0, s - 1) + input.value.slice(s);
        input.setSelectionRange(s - 1, s - 1);
      }
      input.focus();
      refreshResult();
    }],
    ["C", () => { input.value = ""; input.focus(); refreshResult(); }],
  ];
  for (const [label, fn] of extra) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sp-calc-key" + (label === "C" ? " danger" : "");
    b.textContent = label;
    b.addEventListener("click", fn);
    fnRow2.appendChild(b);
  }
  fnBar.appendChild(fnRow2);

  input.addEventListener("input", refreshResult);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      input.value = "";
      refreshResult();
    } else if (e.key === "ArrowUp") {
      if (history.length > 0) {
        e.preventDefault();
        input.value = history[0].expr;
        refreshResult();
      }
    }
  });

  histToggle.addEventListener("click", () => {
    hist.hidden = !hist.hidden;
    histToggle.textContent = hist.hidden ? "历史 ▾" : "历史 ▴";
  });

  renderHistory();
  refreshResult();

  return {
    dispose() {
      root.remove();
    },
  };
}
