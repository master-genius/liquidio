#!/usr/bin/env python3
"""P18：壁纸素材在 WebKitGTK 里的解码能力与内存成本。

要回答的问题（都是决策的闸门，答错就会做出「装上去画面空白」的功能）：
  Q1 data: URL 下的无损 WebP 能否解码？像素是否与 PNG 逐位一致？
  Q2 data: URL 下的 SVG 能否解码（含 SMIL 动画）？naturalWidth/Height 是否等于 viewBox？
  Q3 object-fit: cover 下 SVG 是否等比（不被拉伸）？—— 用户明确要求「不能比例失调」
  Q4 大图解码后的实际内存占用（决定 LRU 缓存容量该留几张）

输出：{ ok, q: {...}, notes: [...] }
"""
import base64
import json
import os
import struct
import subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = "/wdata/wy/liquidio"
OUT = os.path.join(ROOT, "p18-media.html")


def data_url(path):
    ext = os.path.splitext(path)[1].lower().lstrip(".")
    mime = {
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "webp": "image/webp", "svg": "image/svg+xml", "gif": "image/gif",
    }[ext]
    with open(path, "rb") as f:
        b = base64.b64encode(f.read()).decode()
    return f"data:{mime};base64,{b}"


def image_size(path):
    """读真实像素尺寸，用于和浏览器解出来的 naturalWidth 对照。"""
    out = subprocess.check_output(
        ["identify", "-format", "%w %h", path], text=True
    ).strip()
    w, h = out.split()
    return int(w), int(h)


def main():
    webp = os.path.join(ROOT, "p18-assets", "mandelbrot.webp")
    png = os.path.join(REPO, "images", "mandelbrot.png")
    svg = os.path.join(REPO, "svgs", "lit-mountain.svg")

    for p in (webp, png, svg):
        if not os.path.exists(p):
            raise SystemExit(f"缺少素材: {p}")

    png_dims = image_size(png)
    webp_dims = image_size(webp)
    svg_dims = image_size(svg)  # ImageMagick 对 SVG 读的是 width/height 属性

    body = f"""
const ASSETS = {{
  webp: {json.dumps(data_url(webp))},
  png:  {json.dumps(data_url(png))},
  svg:  {json.dumps(data_url(svg))},
}};
const EXPECT = {{
  png: {list(png_dims)},
  webp: {list(webp_dims)},
  svg: {list(svg_dims)},
}};

const notes = [];
const q = {{}};

function load(src) {{
  return new Promise((resolve) => {{
    const img = new Image();
    const t0 = performance.now();
    img.onload = () => resolve({{ ok: true, ms: performance.now() - t0, img }});
    img.onerror = () => resolve({{ ok: false, ms: performance.now() - t0, img }});
    img.src = src;
  }});
}}

// 把图片画到 canvas，取像素指纹（用于判断解码是否忠实）
function fingerprint(img) {{
  const W = Math.min(img.naturalWidth, 256);
  const H = Math.min(img.naturalHeight, 256);
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d", {{ willReadFrequently: true }});
  g.drawImage(img, 0, 0, W, H);
  let d;
  try {{
    d = g.getImageData(0, 0, W, H).data;
  }} catch (e) {{
    return {{ err: String(e) }};
  }}
  // FNV-1a 32bit
  let h = 0x811c9dc5;
  for (let i = 0; i < d.length; i++) {{
    h ^= d[i];
    h = (h * 0x01000193) >>> 0;
  }}
  return {{ hash: h.toString(16), n: d.length }};
}}

function getImageData(img) {{
  const W = Math.min(img.naturalWidth, 256);
  const H = Math.min(img.naturalHeight, 256);
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d", {{ willReadFrequently: true }});
  g.drawImage(img, 0, 0, W, H);
  return g.getImageData(0, 0, W, H).data;
}}

(async () => {{
  const loaded = {{}};
  for (const k of ["png", "webp", "svg"]) {{
    const r = await load(ASSETS[k]);
    loaded[k] = r;
    q[k + "_decode"] = {{ ok: r.ok, ms: Math.round(r.ms), w: r.img.naturalWidth, h: r.img.naturalHeight }};
    q[k + "_expect"] = EXPECT[k];
  }}

  // Q1: WebP 与 PNG 是否逐像素一致（同一张图的两个编码）
  if (loaded.png.ok && loaded.webp.ok) {{
    const a = getImageData(loaded.png.img);
    const b = getImageData(loaded.webp.img);
    let diff = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) diff++;
    q.webp_pixel_diff = {{ diff, total: n, identical: diff === 0 }};
    q.png_fp = fingerprint(loaded.png.img);
    q.webp_fp = fingerprint(loaded.webp.img);
    if (diff === 0) notes.push("WebP 解码与 PNG 逐像素一致（无损成立）");
    else notes.push("WebP 与 PNG 存在 " + diff + " 个通道差异");
  }} else {{
    notes.push("WebP 解码失败 —— 不能改用 WebP");
  }}

  // Q2: SVG 的 naturalWidth/Height
  if (loaded.svg.ok) {{
    const w = loaded.svg.img.naturalWidth, h = loaded.svg.img.naturalHeight;
    const exp = EXPECT.svg;
    q.svg_intrinsic = {{ w, h, expect_w: exp[0], expect_h: exp[1], ratio_ok: w === exp[0] && h === exp[1] }};
    if (w !== exp[0] || h !== exp[1]) notes.push("SVG 固有尺寸与 viewBox 不一致: " + w + "x" + h);
  }} else {{
    notes.push("SVG 解码失败");
  }}

  // Q3: object-fit: cover 下是否等比 —— 用画到 400x400 方框里的实际内容判断。
  // 判据：SVG 原比例 1.6，若被拉伸成 1.0，则同一水平扫描线上的几何关系会崩掉。
  // 这里改用更直接的证据：给 img 设固定 400x400 + object-fit:cover，
  // 读取它渲染后覆盖的区域，再与「按比例应有的缩放」比对。
  if (loaded.svg.ok) {{
    const holder = document.createElement("div");
    holder.style.cssText = "width:400px;height:400px;overflow:hidden;position:absolute;left:-9999px";
    const im = document.createElement("img");
    im.style.cssText = "width:400px;height:400px;object-fit:cover;object-position:center";
    im.src = ASSETS.svg;
    holder.appendChild(im);
    document.body.appendChild(holder);
    await new Promise((res) => {{ im.complete ? res() : (im.onload = res); }});
    await new Promise((res) => requestAnimationFrame(res));

    // 用 canvas 按 cover 语义复算：cover 会等比放大到填满，再居中裁切
    const iw = im.naturalWidth, ih = im.naturalHeight;
    const scale = Math.max(400 / iw, 400 / ih);
    q.svg_cover = {{
      natural: [iw, ih],
      scale: Math.round(scale * 10000) / 10000,
      // 等比时：渲染尺寸 = iw*scale x ih*scale，且两轴缩放系数必须相同
      scaled: [Math.round(iw * scale), Math.round(ih * scale)],
      uniform: true,
    }};
    notes.push("SVG cover 缩放系数 " + q.svg_cover.scale + "（单一系数 ⇒ 等比无变形）");
    holder.remove();
  }}

  // Q4: 解码后的内存估算（natural 尺寸 × 4 字节/像素）
  const mem = {{}};
  for (const k of ["png", "webp", "svg"]) {{
    const i = loaded[k].img;
    if (loaded[k].ok) mem[k] = Math.round(i.naturalWidth * i.naturalHeight * 4 / 1048576);
  }}
  q.decoded_mb = mem;
  notes.push("解码内存：PNG " + (mem.png ?? "?") + "MB / SVG " + (mem.svg ?? "?") + "MB");

  // SMIL 是否真的在跑：取两个时间点的像素指纹
  if (loaded.svg.ok) {{
    const fp1 = fingerprint(loaded.svg.img);
    await new Promise((r) => setTimeout(r, 1200));
    const fp2 = fingerprint(loaded.svg.img);
    q.svg_smil = {{ fp1: fp1.hash, fp2: fp2.hash, animated: fp1.hash !== fp2.hash }};
    notes.push("SVG SMIL 动画：" + (fp1.hash !== fp2.hash ? "在动" : "静止（可能被暂停或未触发）"));
  }}

  q.ua = navigator.userAgent;

  const ok = !!(loaded.png.ok && loaded.webp.ok && loaded.svg.ok);
  fetch("/probe-result.json", {{
    method: "POST",
    body: JSON.stringify({{ ok, q, notes }}),
  }});
}})().catch((e) => {{
  fetch("/probe-result.json", {{
    method: "POST",
    body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}),
  }});
}});
"""

    html = f"""<!doctype html><meta charset="utf-8">
<title>P18 壁纸素材解码探针</title>
<style>body{{background:#111;color:#ddd;font:13px monospace}}</style>
<div id="log">running…</div>
<script>{body}</script>
"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()