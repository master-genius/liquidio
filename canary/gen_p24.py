#!/usr/bin/env python3
"""P24：验证「烘焙位图」与「WebKit 现场渲染 feTurbulence」像素是否一致。

这是烘焙方案能否成立的决定性证据。之前用 ImageMagick 对比只能证明
rsvg 与 inkscape 两个渲染器一致，**不能**代表 WebKit —— 而产品跑在 WebKitGTK 上。

做法：
  1. 让 WebKit 渲染 <rect filter="url(#t)">（现场算 feTurbulence）
  2. 让 WebKit 渲染同一区域上的 <image href="烘焙png">
  3. 两者都 drawImage 到 canvas 取 ImageData，逐通道比对

判据：AE（不同通道数）与最大通道差。若都为 0/极小，烘焙即等价。
"""
import base64
import json
import os
import subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "p24-bakecheck.html")
TMP = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/p24"
REPO = "/wdata/wy/liquidio"

# 参数与 lit-mountain 的 cf0 完全一致
TURB_PARAMS = dict(baseFrequency="0.003", numOctaves="6", seed="12",
                   matrix="0 0 0 0 0.92 0 0 0 0 0.96 0 0 0 0 0.94 4.2 0 0 0 -2.46")
W, H = 1920, 1200

FILTER_SVG = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}">
<defs><filter id="t" x="0%" y="0%" width="100%" height="100%">
<feTurbulence type="fractalNoise" baseFrequency="{TURB_PARAMS['baseFrequency']}"
 numOctaves="{TURB_PARAMS['numOctaves']}" seed="{TURB_PARAMS['seed']}" result="n"/>
<feColorMatrix in="n" type="matrix" values="{TURB_PARAMS['matrix']}"/>
</filter></defs>
<rect x="0" y="0" width="{W}" height="{H}" filter="url(#t)"/>
</svg>"""


def bake_png():
    os.makedirs(TMP, exist_ok=True)
    src = os.path.join(TMP, "src.svg")
    png = os.path.join(TMP, "baked.png")
    with open(src, "w", encoding="utf-8") as f:
        f.write(FILTER_SVG)
    subprocess.run(["magick", "-background", "none", src, png], check=True)
    return png


def main():
    png = bake_png()
    print(f"[bake] {png} ({os.path.getsize(png)/1024:.0f} KB)")

    b64 = base64.b64encode(open(png, "rb").read()).decode()
    filter_url = ("data:image/svg+xml;base64,"
                  + base64.b64encode(FILTER_SVG.encode()).decode())
    baked_url = f"data:image/png;base64,{b64}"

    body = f"""
const SRC_FILTER = {json.dumps(filter_url)};
const SRC_BAKED  = {json.dumps(baked_url)};
const W = {W}, H = {H};
const q = {{}}, notes = [];

function loadImage(src) {{
  return new Promise((resolve, reject) => {{
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("load fail"));
    img.src = src;
  }});
}}

function pixels(img, w, h) {{
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d", {{ willReadFrequently: true }});
  g.clearRect(0, 0, w, h);
  g.drawImage(img, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}}

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

whenReady(async () => {{
  // 取中间一块比对即可（1280x800 足够覆盖不同噪声相位），避免读满幅耗内存
  const CW = 1280, CH = 800;
  const offX = Math.floor((W - CW) / 2), offY = Math.floor((H - CH) / 2);

  const imgF = await loadImage(SRC_FILTER);
  const imgB = await loadImage(SRC_BAKED);
  q.filter_natural = [imgF.naturalWidth, imgF.naturalHeight];
  q.baked_natural = [imgB.naturalWidth, imgB.naturalHeight];

  // 各自画到同尺寸 canvas
  const cF = document.createElement("canvas"); cF.width = W; cF.height = H;
  const cB = document.createElement("canvas"); cB.width = W; cB.height = H;
  const gF = cF.getContext("2d", {{ willReadFrequently: true }});
  const gB = cB.getContext("2d", {{ willReadFrequently: true }});
  gF.clearRect(0,0,W,H); gB.clearRect(0,0,W,H);
  gF.drawImage(imgF, 0, 0, W, H);
  gB.drawImage(imgB, 0, 0, W, H);

  const dF = gF.getImageData(offX, offY, CW, CH).data;
  const dB = gB.getImageData(offX, offY, CW, CH).data;

  let diffCh = 0, maxDelta = 0, sumDelta = 0, nonzero = 0;
  const n = Math.min(dF.length, dB.length);
  for (let i = 0; i < n; i++) {{
    const d = Math.abs(dF[i] - dB[i]);
    if (d !== 0) {{ diffCh++; sumDelta += d; if (d > maxDelta) maxDelta = d; }}
    if (dF[i] !== 0) nonzero++;
  }}
  q.compare = {{
    channels: n,
    diff_channels: diffCh,
    diff_pct: Math.round(diffCh / n * 10000) / 100,
    max_delta: maxDelta,
    mean_delta: diffCh ? Math.round(sumDelta / diffCh * 100) / 100 : 0,
    nonzero_src_channels: nonzero,
  }};
  notes.push("通道差异 " + q.compare.diff_channels + "/" + n +
             " (" + q.compare.diff_pct + "%), 最大差 " + maxDelta +
             ", 平均差 " + q.compare.mean_delta);
  notes.push("源非零通道数 " + nonzero + "（为 0 表示滤镜本身渲染成空图）");

  // 同时给出两者各自的信息量指标，防止「两边都是空白」导致假一致
  const meanOf = (d) => {{ let s = 0; for (let i = 0; i < d.length; i++) s += d[i];
                           return Math.round(s / d.length * 100) / 100; }};
  q.mean_filter = meanOf(dF);
  q.mean_baked = meanOf(dB);
  notes.push("通道均值 filter=" + q.mean_filter + " baked=" + q.mean_baked);

  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = f"""<!doctype html><meta charset="utf-8"><title>P24 烘焙一致性</title>
<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)/1024:.0f} KB)")


if __name__ == "__main__":
    main()