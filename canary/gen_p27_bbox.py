#!/usr/bin/env python3
"""P27：量出 8 个云层 mask 的实际可见包围盒。

为什么要量而不是推算：mask 内部是 ellipse + radialGradient（cloudFade），
软边会向外交叠扩散，数学包围盒不等于"肉眼可见"的范围。用 WebKit 渲染
mask 本身，再按 alpha 阈值取 bbox，得到的是真实可见区。

产物：每层的可见 bbox（相对 rect 左上角），供烘焙时裁切。
判据：alpha > 1% 视为可见（更低的肉眼不可辨，裁掉不影响观感）。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
SVG = os.path.join(REPO, "svgs-src", "lit-mountain.vector.svg")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"


def parse(svg_text):
    """取出每层的 rect 几何 + mask 内容（去掉 mask 外壳）。"""
    out = []
    for i in range(8):
        rm = re.search(r'<g id="cu%d"><rect([^>]*)/></g>' % i, svg_text, re.S)
        mm = re.search(r'<mask id="cm%d"([^>]*)>(.*?)</mask>' % i, svg_text, re.S)
        if not rm or not mm:
            raise SystemExit(f"解析 cu{i}/cm{i} 失败")

        def attr(name, text, default="0"):
            m = re.search(r'%s="([^"]*)"' % name, text)
            return m.group(1) if m else default

        out.append({
            "i": i,
            "w": float(attr("width", rm.group(1))),
            "h": float(attr("height", rm.group(1))),
            "transform": attr("transform", rm.group(1), ""),
            "mask_attrs": mm.group(1).strip(),
            "mask_body": mm.group(2),
        })
    return out


def main():
    svg_text = open(SVG, encoding="utf-8").read()
    layers = parse(svg_text)

    # 取 cloudFade 定义（mask 依赖它）
    fade = re.search(r'<radialGradient id="cloudFade"[^>]*>.*?</radialGradient>',
                     svg_text, re.S)
    fade_def = fade.group(0) if fade else ""

    tasks = []
    for L in layers:
        # 只画 mask 本身：白 rect 被 mask 裁 → 渲染出 alpha 分布
        s = (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{L["w"]:g}" height="{L["h"]:g}">'
            f'<defs>{fade_def}'
            f'<mask id="m" {L["mask_attrs"]}>{L["mask_body"]}</mask></defs>'
            f'<rect width="{L["w"]:g}" height="{L["h"]:g}" fill="#fff" mask="url(#m)"/>'
            f"</svg>"
        )
        tasks.append({"id": f"cm{L['i']}", "w": int(L["w"]), "h": int(L["h"]), "svg": s})

    body = f"""
const TASKS = {json.dumps(tasks)};
const q = {{}};
const notes = [];

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

function bboxOf(img, w, h, thresh) {{
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d", {{ willReadFrequently: true }});
  g.clearRect(0, 0, w, h);
  g.drawImage(img, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const t = Math.round(thresh * 255);
  let x0 = w, y0 = h, x1 = -1, y1 = -1, visible = 0;
  for (let y = 0; y < h; y++) {{
    for (let x = 0; x < w; x++) {{
      if (d[(y * w + x) * 4 + 3] > t) {{
        visible++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }}
    }}
  }}
  if (x1 < 0) return {{ empty: true }};
  return {{
    x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1,
    coverage_pct: Math.round(visible / (w * h) * 10000) / 100,
    bbox_pct: Math.round((x1 - x0 + 1) * (y1 - y0 + 1) / (w * h) * 10000) / 100,
  }};
}}

whenReady(async () => {{
  for (const t of TASKS) {{
    const img = new Image();
    img.src = "data:image/svg+xml;base64," + btoa(t.svg);
    await new Promise((res) => {{ img.complete ? res() : (img.onload = res); img.onerror = res; }});
    const b = bboxOf(img, t.w, t.h, 0.01);
    q[t.id] = {{ size: [t.w, t.h], bbox: b }};
    notes.push(t.id + " " + t.w + "x" + t.h + " -> " +
      (b.empty ? "EMPTY" : b.w + "x" + b.h + " @" + b.x + "," + b.y +
       " 可见" + b.coverage_pct + "%  bbox占" + b.bbox_pct + "%"));
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""

    html = ('<!doctype html><meta charset="utf-8"><title>P27</title>'
            f"<script>{body}</script>")
    page = os.path.join(ROOT, "p27-mask.html")
    with open(page, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {page} ({os.path.getsize(page)/1024:.0f} KB)")

    result = os.path.join(ROOT, "p27-result.json")
    if os.path.exists(result):
        os.remove(result)
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "serve.py"), "p27"],
                           cwd=ROOT, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
    time.sleep(1.5)
    env = dict(os.environ, DISPLAY=os.environ.get("DISPLAY", ":1"), GDK_BACKEND="x11")
    mb = subprocess.Popen([MB, "http://127.0.0.1:8971/p27-mask.html"],
                          env=env, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL)
    try:
        for _ in range(150):
            if os.path.exists(result):
                break
            time.sleep(1)
        if not os.path.exists(result):
            raise SystemExit("超时")
        data = json.load(open(result, encoding="utf-8"))
        if not data.get("ok"):
            raise SystemExit(f"失败: {data.get('notes')}")
        print("\n=== 各层可见包围盒 ===")
        for n in data["notes"]:
            print(" ", n)
        json.dump(data["q"], open(os.path.join(ROOT, "p27-bboxes.json"), "w"),
                  indent=2)
        print(f"\n[out] {os.path.join(ROOT, 'p27-bboxes.json')}")
    finally:
        mb.terminate(); srv.terminate()
        time.sleep(0.3)
        for p in (mb, srv):
            try: p.kill()
            except Exception: pass
        if os.path.exists(result):
            os.remove(result)


if __name__ == "__main__":
    main()