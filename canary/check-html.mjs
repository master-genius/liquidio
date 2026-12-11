#!/usr/bin/env node
/**
 * 校验 html/*.html 里的内联模块脚本。
 *
 * 为什么需要这个检查：
 *   着色器源码写成 JS 模板字符串（反引号）。只要 GLSL **注释里**出现
 *   一个反引号，模板串就被提前闭合，后续 GLSL 变成 JS 源码 →
 *   整个模块语法错误 → 页面既不 ready 也不 fail（fail() 自身也没跑），
 *   表现为「黑屏且无任何报错」。这是最难定位的一类故障：
 *   探针只会得到 ready:false，浏览器控制台不在探针视野内。
 *
 * 两项检查互补，缺一不可：
 *   1. node --check 抽出的模块段 —— 能给出准确的语法错误与内部行号。
 *      反引号**错位但总数为偶数**时（GLSL 注释里两个反引号），
 *      语法必然崩，只有这一项能捕获。
 *   2. 反引号奇偶性 —— 总数为奇数时必然有模板串被截断，
 *      这一项比语法报错更早、更直接地指出根因。
 *
 * 用法：node canary/check-html.mjs [file...]
 *   缺省检查 milky-way.html 与 lit-mountain.html。
 */
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["html/milky-way.html", "html/lit-mountain.html"];

const tmp = mkdtempSync(join(tmpdir(), "lio-check-"));
let failed = false;

for (const f of files) {
  let src;
  try {
    src = readFileSync(f, "utf8");
  } catch {
    console.log(`SKIP ${f} (not found)`);
    continue;
  }

  const problems = [];
  const mods = [...src.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)];
  if (mods.length === 0) problems.push('未找到 <script type="module">');

  mods.forEach((m, i) => {
    // --- 1. 语法检查（含反引号错位导致的崩溃） ---
    const out = join(tmp, `${basename(f, ".html")}-${i}.mjs`);
    writeFileSync(out, m[1]);
    try {
      execFileSync(process.execPath, ["--check", out], { stdio: "pipe" });
    } catch (e) {
      const msg = (e.stderr || "").toString();
      const line = /:(\d+)\n/.exec(msg);
      problems.push(
        `模块 #${i} 语法错误${line ? `（模块内第 ${line[1]} 行）` : ""}：`
        + msg.split("\n").slice(0, 4).join(" ").trim()
      );
    }

    // --- 2. 反引号成对性 ---
    const n = (m[1].match(/`/g) || []).length;
    if (n % 2 !== 0) {
      problems.push(
        `模块 #${i} 反引号数为奇数（${n}）—— 必然有模板串被提前闭合；`
        + "常见原因是 GLSL 注释里写了反引号"
      );
    }
  });

  if (problems.length) {
    failed = true;
    console.log(`FAIL ${f}`);
    for (const p of problems) console.log(`  · ${p}`);
  } else {
    console.log(`OK   ${f}  (模块段 ${mods.length}，反引号成对)`);
  }
}

process.exit(failed ? 1 : 0);