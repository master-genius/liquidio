#!/usr/bin/env python3
"""生成 P7 探针页：测 G1 fBm / G2 domain warp / G3 superformula / G6 voronoi 的真实耗时。

设计要点（这些决定数据是否有意义）：
  - 每个算法测三档：长边 1280@1.5(=1920x1230)、1920@1、2560
  - 每档重复 3 次取中位数，剔除 JIT 预热与 GC 抖动
  - 用 performance.now()，不用 Date.now()
  - 同时测 OffscreenCanvas 与 Worker 可用性（§1.5.3 依赖这两个结论）
  - 采样后做一次亮度压缩（§1.5.2 的 k=0.35）并计入耗时
  - 结果写进 title，供截图/日志抓取；也打印到 console
"""

HTML = r"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>P7-pending</title>
<style>body{background:#111;color:#ddd;font:14px monospace;padding:16px}
td{padding:2px 10px} .ok{color:#7fd} .bad{color:#f88}</style></head>
<body><h3>P7 — 壁纸生成器耗时实测</h3><div id="out">running…</div>
<script>
// ---------- 噪声基元 ----------
function makePerm(seed){
  const p = new Uint8Array(512); let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const perm = new Uint8Array(256);
  for (let i = 0; i < 256; i++) perm[i] = i;
  for (let i = 255; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  for (let i = 0; i < 512; i++) p[i] = perm[i & 255];
  return p;
}
function grad2(h, x, y){
  switch (h & 7) {
    case 0: return  x + y; case 1: return  x - y; case 2: return -x + y; case 3: return -x - y;
    case 4: return  x;     case 5: return -x;     case 6: return  y;     default: return -y;
  }
}
const fade = t => t * t * t * (t * (t * 6 - 15) + 10);

// Perlin 2D
function perlin(p, x, y){
  const X = Math.floor(x) & 255, Y = Math.floor(y) & 255;
  const xf = x - Math.floor(x), yf = y - Math.floor(y);
  const u = fade(xf), v = fade(yf);
  const aa = p[p[X] + Y], ab = p[p[X] + Y + 1], ba = p[p[X + 1] + Y], bb = p[p[X + 1] + Y + 1];
  const x1 = grad2(aa, xf, yf)     + u * (grad2(ba, xf - 1, yf)     - grad2(aa, xf, yf));
  const x2 = grad2(ab, xf, yf - 1) + u * (grad2(bb, xf - 1, yf - 1) - grad2(ab, xf, yf - 1));
  return x1 + v * (x2 - x1);
}

// fBm：Σ aᵏ·noise(2ᵏ·p)，octaves 6, lacunarity 2, gain 0.5
function fbm(p, x, y, oct){
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < oct; i++){ sum += amp * perlin(p, x * freq, y * freq); norm += amp; amp *= 0.5; freq *= 2; }
  return sum / norm;
}

// ---------- 四个生成器：只算灰度场，写进 Float32Array ----------
function genFbm(px, w, h, seed){
  const p = makePerm(seed), out = new Float32Array(px);
  const sc = 1 / 220;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    out[y * w + x] = fbm(p, x * sc, y * sc, 6);
  return out;
}
function genWarp(px, w, h, seed){
  // f(p + f(p + f(p)))，复用 fBm 三次（§1.5.1 G2）
  const p = makePerm(seed), out = new Float32Array(px);
  const sc = 1 / 260;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++){
    const wx = fbm(p, x * sc + 5.2, y * sc + 1.3, 3);
    const wy = fbm(p, x * sc + 1.7, y * sc + 9.2, 3);
    out[y * w + x] = fbm(p, (x + 40 * wx) * sc, (y + 40 * wy) * sc, 4);
  }
  return out;
}
function genSuperformula(px, w, h, seed){
  // Gielis 超公式，极坐标采样
  const out = new Float32Array(px);
  const m = 7, n1 = 0.3, n2 = 0.6, n3 = 0.6, a = 1, b = 1;
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.46;
  const sp = Math.pow(Math.abs(Math.cos(m * 0 / 4) / a), n2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++){
    const dx = (x - cx) / R, dy = (y - cy) / R;
    const r = Math.hypot(dx, dy), th = Math.atan2(dy, dx);
    const t1 = Math.pow(Math.abs(Math.cos(m * th / 4) / a), n2);
    const t2 = Math.pow(Math.abs(Math.sin(m * th / 4) / b), n3);
    const rr = Math.pow(t1 + t2, -1 / n1);
    out[y * w + x] = Math.max(-1, Math.min(1, (rr - r) * 0.5));
  }
  return out;
}
function genVoronoi(px, w, h, seed){
  // Worley F1/F2，网格加速
  const out = new Float32Array(px);
  let s = seed >>> 0; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const CELL = 64, gw = Math.ceil(w / CELL) + 1, gh = Math.ceil(h / CELL) + 1;
  const ptsX = new Float32Array(gw * gh), ptsY = new Float32Array(gw * gh);
  for (let i = 0; i < gw * gh; i++){ ptsX[i] = rnd() * CELL; ptsY[i] = rnd() * CELL; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++){
    const gx = (x / CELL) | 0, gy = (y / CELL) | 0;
    let f1 = 1e9, f2 = 1e9;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++){
      const cx = gx + i, cy = gy + j;
      if (cx < 0 || cy < 0 || cx >= gw || cy >= gh) continue;
      const k = cy * gw + cx;
      const d = Math.hypot(x - (cx * CELL + ptsX[k]), y - (cy * CELL + ptsY[k]));
      if (d < f1){ f2 = f1; f1 = d; } else if (d < f2) f2 = d;
    }
    out[y * w + x] = (f2 - f1) / CELL;
  }
  return out;
}

// ---------- 亮度压缩 + 着色（§1.5.2 的 k=0.35）----------
function shade(field, w, h){
  const img = new ImageData(w, h), d = img.data, k = 0.35;
  for (let i = 0, n = w * h; i < n; i++){
    let L = field[i] * 0.5 + 0.5;          // -1..1 -> 0..1
    L = 0.5 + (L - 0.5) * k;               // 收窄亮度带
    const v = Math.max(0, Math.min(255, L * 255)) | 0;
    d[i * 4] = (v * 0.55) | 0; d[i * 4 + 1] = (v * 0.72) | 0; d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
  }
  return img;
}

const GEN = { fbm: genFbm, warp: genWarp, superformula: genSuperformula, voronoi: genVoronoi };
const SIZES = [[1920, 1230, "1920x1230@1.5"], [1920, 1200, "1920x1200@1"], [2560, 1600, "2560x1600"]];

function median(a){ const b = a.slice().sort((x, y) => x - y); return b[(b.length / 2) | 0]; }

function bench(){
  const rows = [];
  for (const [algo, fn] of Object.entries(GEN)){
    for (const [w, h, tag] of SIZES){
      const times = [];
      let field = null;
      for (let r = 0; r < 3; r++){
        const t0 = performance.now();
        field = fn(w * h, w, h, 12345);
        const img = shade(field, w, h);   // 着色也计入（真实链路的一部分）
        const t1 = performance.now();
        times.push(t1 - t0);
        if (r === 2) var lastImg = img;
      }
      const ms = median(times);
      rows.push({ algo, tag, ms, all: times.map(t => +t.toFixed(0)) });
      // 把最后一档画出来，人眼确认「出的是不是图」而非一堆噪声
      if (w === 1920 && h === 1200){
        const c = document.createElement("canvas"); c.width = w; c.height = h;
        const ctx = c.getContext("2d"); ctx.putImageData(lastImg, 0, 0);
        const thumb = document.createElement("canvas"); thumb.width = 320; thumb.height = 200;
        thumb.getContext("2d").drawImage(c, 0, 0, 320, 200);
        thumb.style.cssText = "margin:4px;border:1px solid #444";
        document.body.appendChild(thumb);
      }
    }
  }
  return rows;
}

// ---------- 能力探测 ----------
const caps = {
  OffscreenCanvas: typeof OffscreenCanvas !== "undefined",
  Worker: typeof Worker !== "undefined",
  canvas2dWillReadFrequently: !!document.createElement("canvas").getContext("2d", { willReadFrequently: true }),
};

try {
  const t0 = performance.now();
  const rows = bench();
  const total = performance.now() - t0;
  const lines = rows.map(r =>
    `<tr><td>${r.algo}</td><td>${r.tag}</td><td class="${r.ms < 400 ? 'ok' : 'bad'}">${r.ms.toFixed(0)} ms</td><td>[${r.all}]</td></tr>`).join("");
  document.getElementById("out").innerHTML =
    `<p>caps: ${JSON.stringify(caps)}</p>` +
    `<table><tr><th>算法</th><th>尺寸</th><th>中位数</th><th>3 次</th></tr>${lines}</table>` +
    `<p>总耗时(12 组×3 次): ${total.toFixed(0)} ms</p>`;
  const summary = rows.map(r => `${r.algo}@${r.tag}=${r.ms.toFixed(0)}ms`).join(" ");
  document.title = "P7-DONE " + summary;
  const payload = JSON.stringify({ ok: true, caps, rows, total, ua: navigator.userAgent });
  fetch("/probe-result.json", { method: "POST", body: payload })
    .catch(() => { document.title = "P7-POSTFAIL " + summary; });
  console.log("P7_RESULT " + payload);
} catch (e) {
  document.title = "P7-ERROR " + e.message;
  document.getElementById("out").textContent = "ERROR: " + e.message + "\n" + e.stack;
  fetch("/probe-result.json", { method: "POST", body: JSON.stringify({ ok: false, error: e.message, stack: e.stack, ua: navigator.userAgent }) }).catch(() => {});
}
</script></body></html>
"""

import os
import sys

OUT = os.path.dirname(os.path.abspath(__file__))
path = os.path.join(OUT, "p7-bench.html")
with open(path, "w", encoding="utf-8") as f:
    f.write(HTML)
print(f"written: {path}  ({len(HTML)} bytes)")