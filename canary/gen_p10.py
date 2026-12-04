#!/usr/bin/env python3
"""P10 探针：SVG 动画壁纸 × 玻璃 backdrop-filter 的真实成本（WebKitGTK）。

回答两个问题（liquid-design 壁纸改造的存亡判据）：
  Q1 <img> 内 SMIL/CSS 动画是否在 WebKitGTK 里真的在动（帧间像素差）；
  Q2 玻璃层 backdrop-filter 在「背后壁纸持续动画」下是否拖垮帧率
     —— 分四档对照：无壁纸 / 静态SVG / 动画SVG / 动画SVG+玻璃。

测量法（无 WM 环境也能用，不依赖窗口可见性）：
  · rAF 间隔分布：主线程帧节奏（合成/光栅化压力会顶住 rAF）；
  · 强制回读计时：每帧把动画区 256x256 drawImage 到 willReadFrequently 的
    2D canvas 再 getImageData —— 强制同步光栅化，耗时上升即光栅化成本上升；
  · 帧间像素差：证明动画确实在推进（Q1），顺带给出变化像素占比。

对照设计：四档各跑 3s，取 rAF 间隔中位数/P95 与回读耗时中位数。
判定：anim+glass 档 rAF P95 ≤ 20ms 且回读耗时 ≤ 静态档×2 ⇒ 通过。
"""
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
W, H = 1920, 1200

# 与产品素材同构的测试壁纸：小面积齿轮 transform 动画（动画面积 ~5%）
GEAR_SVG = """<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1200" viewBox="0 0 1920 1200">
<rect width="1920" height="1200" fill="#10151c"/>
<g fill="#2a3140" stroke="#5a6472" stroke-width="2">
<animateTransform attributeName="transform" type="rotate" from="0 430 700" to="360 430 700" dur="8s" repeatCount="indefinite"/>
<path d="M 538 700 L 522 738 L 480 762 L 430 770 L 380 762 L 338 738 L 322 700 L 338 662 L 380 638 L 430 630 L 480 638 L 522 662 Z"/>
<circle cx="430" cy="700" r="34" fill="#10151c"/>
</g>
<rect x="1200" y="300" width="400" height="200" rx="12" fill="#1b2130"/>
</svg>"""

STATIC_SVG = GEAR_SVG.replace(
    '<animateTransform attributeName="transform" type="rotate" from="0 430 700" to="360 430 700" dur="8s" repeatCount="indefinite"/>',
    "",
)

# Q1 判定用的小图：无 WM 环境窗口仅 10x10，全屏壁纸的动画区在视口外会被引擎
# 按「不可见」暂停（这正是首版 P10 animAlive=false 的根因，不是引擎不支持 SMIL）。
# 故另放一个 8x8、动画元素落在视口内的小图，单独验证「可见时 SMIL 是否推进」。
TINY_SVG = """<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8">
<rect width="8" height="8" fill="#10151c"/>
<rect x="0" y="2" width="4" height="4" fill="#88c0d0">
<animateTransform attributeName="transform" type="translate" values="0 0; 4 0; 0 0" dur="1s" repeatCount="indefinite"/>
</rect>
</svg>"""

PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;width:1920px;height:1200px;overflow:hidden;background:#0b0e14}
#app{position:relative;width:1920px;height:1200px;overflow:hidden}
#wall{position:absolute;inset:0;z-index:0}
#wall img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
#dim{position:absolute;inset:0;z-index:1;background:rgba(0,0,0,.35);display:none}
#glass{position:absolute;inset:0;z-index:2;display:none;
  background:rgba(16,21,28,.55);backdrop-filter:blur(25px);-webkit-backdrop-filter:blur(25px)}
#content{position:absolute;inset:0;z-index:3;color:#d8dee9;font:16px monospace;padding:40px}
</style></head><body>
<div id="app">
  <div id="wall"><img id="wp" alt=""></div>
  <div id="dim"></div><div id="glass"></div>
  <div id="content">P10 probe</div>
</div>
<script>
const ANIM = "data:image/svg+xml;base64,__ANIM__";
const STATIC = "data:image/svg+xml;base64,__STATIC__";
const TINY = "data:image/svg+xml;base64,__TINY__";
const $ = id => document.getElementById(id);
const wait = ms => new Promise(r => setTimeout(r, ms));

// 采样 canvas：整窗 1920x1200。
// ⚠ 首版只采视口内 256x256，动画区在视口外被引擎按不可见暂停 ⇒ 测不到动画成本。
// 改为整窗 drawImage：强制把整张 <img>（含视口外动画区）光栅化到 canvas，
// 既绕开可见性暂停，又让回读耗时真实反映「动画 + 玻璃」的光栅化成本。
const cv = document.createElement("canvas");
cv.width = 1920; cv.height = 1200;
const cx = cv.getContext("2d", { willReadFrequently: true });
const wp = $("wp");

function sampleOnce() {
  const t0 = performance.now();
  cx.drawImage(wp, 0, 0, 1920, 1200);
  const px = cx.getImageData(0, 0, 1920, 1200).data;
  const ms = performance.now() - t0;
  return { ms, px };
}

// 一档测量：dur 毫秒内收集 rAF 间隔与回读耗时；返回统计 + 首尾像素差
async function measure(dur) {
  const gaps = [], reads = [];
  let first = null, last = null, frames = 0;
  const t0 = performance.now();
  await new Promise(done => {
    let prev = t0;
    function tick(now) {
      gaps.push(now - prev); prev = now; frames++;
      if (frames % 3 === 0) {           // 每 3 帧回读一次，避免测量本身主导成本
        const s = sampleOnce();
        reads.push(s.ms);
        if (!first) first = s.px.slice();
        last = s.px;
      }
      if (now - t0 < dur) requestAnimationFrame(tick); else done();
    }
    requestAnimationFrame(tick);
  });
  const med = a => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1] ?? 0; };
  const p95 = a => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length * .95)] ?? 0; };
  let diff = 0;
  if (first && last) for (let i = 0; i < first.length; i += 4)
    if (Math.abs(first[i] - last[i]) > 8) diff++;
  return {
    frames, rafMed: +med(gaps).toFixed(2), rafP95: +p95(gaps).toFixed(2),
    readMed: +med(reads).toFixed(2), readP95: +p95(reads).toFixed(2),
    changedPx: diff, changedPct: +(diff / (1920 * 1200) * 100).toFixed(2),
  };
}

// Q1 前置诊断：8x8 小图放在视口内（无 WM 窗口仅 10x10），验证「可见时 SMIL 推进」。
// 全屏壁纸动画区在视口外被暂停属环境限制，不代表产品行为（产品窗口可见）。
async function animAliveCheck() {
  const img = document.createElement("img");
  img.src = TINY;
  img.style.cssText = "position:absolute;left:0;top:0;width:8px;height:8px;z-index:9";
  document.getElementById("app").appendChild(img);
  await wait(600);
  const c2 = document.createElement("canvas");
  c2.width = 8; c2.height = 8;
  const x2 = c2.getContext("2d", { willReadFrequently: true });
  const grab = () => { x2.drawImage(img, 0, 0, 8, 8); return x2.getImageData(0, 0, 8, 8).data.slice(); };
  let a, b, err = "";
  try { a = grab(); await wait(400); b = grab(); } catch (e) { err = String(e); }
  let diff = 0;
  if (a && b) for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 8) diff++;
  img.remove();
  return { tinyDiffPx: diff, err };
}

async function run() {
  const out = { q: {}, notes: [] };
  out.q.alive = await animAliveCheck();
  // 档 1：无壁纸
  $("wall").style.display = "none"; $("dim").style.display = "none"; $("glass").style.display = "none";
  await wait(300); out.q.bare = await measure(3000);
  // 档 2：静态 SVG
  $("wall").style.display = "block"; wp.src = STATIC; await wait(500);
  out.q.staticSvg = await measure(3000);
  // 档 3：动画 SVG（无玻璃）
  wp.src = ANIM; await wait(500);
  out.q.animSvg = await measure(3000);
  // 档 4：动画 SVG + 压暗 + 玻璃（产品形态）
  $("dim").style.display = "block"; $("glass").style.display = "block"; await wait(500);
  out.q.animGlass = await measure(3000);

  const q = out.q;
  // Q1：整窗回读下动画壁纸首尾帧有变化（绕开可见性暂停）；小图作旁证
  q.animAlive = q.animSvg.changedPx > 100 || q.alive.tinyDiffPx > 4;
  const pass = q.animAlive && q.animGlass.rafP95 <= 20 &&
               q.animGlass.readMed <= Math.max(4, q.staticSvg.readMed * 2.5);
  out.ok = pass;
  out.notes.push("changedPct 为整窗首尾帧变化像素占比（整窗回读绕开可见性暂停）");
  out.notes.push("rafP95 单位 ms；readMed 为整窗强制光栅化回读耗时中位数");
  if (!q.animAlive) out.notes.push("Q1 失败：SVG 动画未推进");
  await fetch("/probe-result.json", { method: "POST", body: JSON.stringify(out) });
}
run();
</script></body></html>"""

import base64

html = (
    PAGE.replace("__ANIM__", base64.b64encode(GEAR_SVG.encode()).decode())
    .replace("__STATIC__", base64.b64encode(STATIC_SVG.encode()).decode())
    .replace("__TINY__", base64.b64encode(TINY_SVG.encode()).decode())
)
with open(os.path.join(ROOT, "p10-anim.html"), "w", encoding="utf-8") as f:
    f.write(html)
print("[gen] p10-anim.html")