#!/usr/bin/env python3
"""P28：优化版与原始版的像素一致性验收。

这是"优化是否等价"的最终判据。不要用全图均值（会把错位平均掉），
要逐像素比较，并单独看差异的空间分布 —— 若差异集中在边缘/接缝，
说明是裁切错位；若均匀分布，则是 WebP 编码误差。

对比：
  orig    原始 feTurbulence 版（基准）
  baked   优化版（内联裁剪 WebP）
  diff    两者差异图（放大 8 倍便于观察结构）
"""
import base64
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
OUT = os.path.join(ROOT, "p28-parity.html")
BAKED = os.path.join(REPO, "svgs", "lit-mountain.svg")
ORIG = os.path.join(REPO, "svgs", "lit-mountain.svg.orig")


def durl(t):
    return "data:image/svg+xml;base64," + base64.b64encode(t.encode()).decode()


def main():
    baked = open(BAKED, encoding="utf-8").read()
    orig = open(ORIG, encoding="utf-8").read()

    body = f"""
const SRC_ORIG  = {json.dumps(durl(orig))};
const SRC_BAKED = {json.dumps(durl(baked))};
const q = {{}}, notes = [];
const W = 1280, H = 800;

function loadImage(src) {{
  return new Promise((res) => {{
    const im = new Image();
    im.onload = () => res(im); im.onerror = () => res(null); im.src = src;
  }});
}}

function pixelData(img) {{
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d", {{ willReadFrequently: true }});
  g.clearRect(0, 0, W, H);
  g.drawImage(img, 0, 0, W, H);
  return g.getImageData(0, 0, W, H).data;
}}

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

whenReady(async () => {{
  const a = await loadImage(SRC_ORIG);
  const b = await loadImage(SRC_BAKED);
  if (!a || !b) {{
    fetch("/probe-result.json", {{ method: "POST",
      body: JSON.stringify({{ ok: false, q, notes: ["加载失败 a=" + !!a + " b=" + !!b] }}) }});
    return;
  }}
  await new Promise((r) => setTimeout(r, 600));

  const da = pixelData(a), db = pixelData(b);
  const n = Math.min(da.length, db.length);

  let diffCh = 0, maxD = 0, sumD = 0;
  // 差异的空间分布：按 16x16 格子统计，用于判断是"错位"还是"均匀噪声差"
  const GX = 16, GY = 16;
  const grid = new Array(GX * GY).fill(0);
  let rowHeavy = 0;

  for (let i = 0; i < n; i += 4) {{
    const px = (i / 4) % W, py = Math.floor((i / 4) / W);
    let local = 0;
    for (let k = 0; k < 4; k++) {{
      const d = Math.abs(da[i + k] - db[i + k]);
      if (d > 0) {{ diffCh++; local += d; sumD += d; if (d > maxD) maxD = d; }}
    }}
    if (local > 0) {{
      const gi = Math.min(GY - 1, Math.floor(py / (H / GY))) * GX +
                 Math.min(GX - 1, Math.floor(px / (W / GX)));
      grid[gi] += local;
    }}
  }}

  // 有多少格子显著偏离中位数 → 结构化差异（错位）的信号
  const sorted = grid.slice().sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)];
  const maxCell = sorted[sorted.length - 1];
  rowHeavy = median ? Math.round(maxCell / Math.max(1, median) * 10) / 10 : 0;

  // 预乘 alpha 后的 RMSE（真正影响观感的量）
  let se = 0, cnt = 0;
  for (let i = 0; i < n; i += 4) {{
    // 用 alpha 加权：透明区的 RGB 差异看不见
    const aa = da[i + 3] / 255, ab = db[i + 3] / 255;
    for (let k = 0; k < 3; k++) {{
      const va = da[i + k] * aa, vb = db[i + k] * ab;
      se += (va - vb) * (va - vb); cnt++;
    }}
  }}
  const rmse = Math.sqrt(se / cnt);

  q.compare = {{
    channels: n,
    diff_channels: diffCh,
    diff_pct: Math.round(diffCh / n * 10000) / 100,
    max_delta: maxD,
    mean_delta: diffCh ? Math.round(sumD / diffCh * 100) / 100 : 0,
    premultiplied_rmse: Math.round(rmse * 1000) / 1000,
    grid_median: Math.round(median),
    grid_max: Math.round(maxCell),
    structure_ratio: rowHeavy,
  }};
  notes.push("通道差异 " + q.compare.diff_pct + "%, 最大差 " + maxD);
  notes.push("预乘 RMSE = " + q.compare.premultiplied_rmse + " / 255");
  notes.push("差异空间分布：中位格 " + q.compare.grid_median +
             "，最大格 " + q.compare.grid_max +
             "，比值 " + q.compare.structure_ratio +
             (q.compare.structure_ratio > 5 ? " ← 有结构化差异（疑似错位）" : " ← 均匀分布（编码误差）"));

  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST",
    body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = ('<!doctype html><meta charset="utf-8"><title>P28</title>'
            f'<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>')
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)/1024/1024:.2f} MB)")


if __name__ == "__main__":
    main()