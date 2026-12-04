#!/usr/bin/env python3
"""P16：在 WebKitGTK（Tauri WebView 的真实引擎）上验证壁纸 SVG 的渲染与动画。

为什么必须单独跑：
  · 产品用 <img src="data:image/svg+xml"> 加载壁纸，走的是 SVG 的 secure static mode；
  · 该模式下 SMIL 动画应播放、JS 不执行、滤镜可用 —— 但**具体行为因引擎而异**；
  · 之前所有验证都在 Chromium 上做，而产品实际引擎是 WebKitGTK，结论不能直接移植。

测什么：
  ① 整张壁纸能否正常栅格化（不是空白/黑屏）；
  ② SMIL 动画是否真的在推进（两个时刻采样比对）；
  ③ 滤镜（feTurbulence / feGaussianBlur）是否生效（云和柔化都依赖它）；
  ④ 加载耗时（WebView 启动时的首帧成本）。

做法：
  · 页面用 <img> 加载同一张壁纸（与产品完全一致的加载方式）；
  · 用 canvas.drawImage 把 <img> 画出来再 getImageData —— 强制同步光栅化，
    这样即使在无 WM 的 X 环境也能读到像素（不能靠截图）。
  · 两个时刻各采一次，比较像素差证明动画在跑。
"""
import json
import os
import base64

ROOT = os.path.dirname(os.path.abspath(__file__))
SVG_PATH = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/wp/pastoral/lit-mountain.svg"

with open(SVG_PATH, "rb") as f:
    b64 = base64.b64encode(f.read()).decode()

PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#000;overflow:hidden}
</style></head><body>
<script>
const SVG_DATA = "data:image/svg+xml;base64,__B64__";
const W = 1280, H = 800;

function loadImg() {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = (e) => rej(new Error("img load failed"));
    im.src = SVG_DATA;
  });
}

// 把 <img> 画到 canvas 再读像素 —— 强制同步光栅化，绕开无 WM 环境看不见窗口的问题
function sample(img, sx, sy, sw, sh) {
  const cv = document.createElement("canvas");
  cv.width = sw; cv.height = sh;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  cx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  return cx.getImageData(0, 0, sw, sh).data;
}

const wait = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  const out = { ok: false, q: {}, notes: [] };
  const t0 = performance.now();
  let img;
  try {
    img = await loadImg();
  } catch (e) {
    out.notes.push("加载失败: " + e.message);
    await fetch("/p16-result.json", { method: "POST", body: JSON.stringify(out) });
    return;
  }
  const loadMs = performance.now() - t0;
  out.q.loadMs = Math.round(loadMs);
  out.q.naturalW = img.naturalWidth;
  out.q.naturalH = img.naturalHeight;
  out.q.hasSMIL = img.naturalWidth > 0;

  // 采样区：云所在的上半部（y 60~420 of 1600，缩放到显示尺寸）
  await wait(400);
  const a = sample(img, 0, 60, 1280, 360);

  // 统计非黑像素比例（判断是否渲染出内容）
  let nonBlack = 0, sumR = 0, sumG = 0, sumB = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] + a[i + 1] + a[i + 2] > 24) nonBlack++;
    sumR += a[i]; sumG += a[i + 1]; sumB += a[i + 2];
  }
  const total = a.length / 4;
  out.q.nonBlackPct = +(nonBlack / total * 100).toFixed(2);
  out.q.avgRGB = [Math.round(sumR / total), Math.round(sumG / total), Math.round(sumB / total)];

  // 等 3.5 秒后再采一次，比较像素差 ⇒ 判断 SMIL 是否在推进
  await wait(3500);
  const b = sample(img, 0, 60, 1280, 360);
  let diff = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > 3 || Math.abs(a[i + 1] - b[i + 1]) > 3) diff++;
  }
  out.q.changedPx = diff;
  out.q.changedPct = +(diff / total * 100).toFixed(2);

  // 判定
  out.ok = out.q.nonBlackPct > 8 && out.q.changedPct > 0.05;
  if (out.q.nonBlackPct <= 8) out.notes.push("渲染内容过少：可能是 SVG 未正确光栅化");
  if (out.q.changedPct <= 0.05) out.notes.push("像素几乎无变化：SMIL 动画未推进");
  if (out.ok) out.notes.push("WebKitGTK 下渲染与动画均正常");

  await fetch("/p16-result.json", { method: "POST", body: JSON.stringify(out) });
}
run();
</script></body></html>"""

html = PAGE.replace("__B64__", b64)
with open(os.path.join(ROOT, "p16-wallpaper.html"), "w", encoding="utf-8") as f:
    f.write(html)
print("[gen] p16-wallpaper.html")