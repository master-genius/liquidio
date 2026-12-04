#!/usr/bin/env python3
"""P31：逐层对比原始版 vs 优化版（全程 WebKit 渲染）。

教训：上一轮用 ImageMagick 逐层渲染做对比，得到 orig_L*=0.527 的荒谬读数——
那是 rsvg 对 feTurbulence 的实现差异（P24 已证明与 WebKit 差 19%），
不是真的差异。**任何涉及 feTurbulence 的比较都必须在 WebKit 里做。**

本探针把 16 个单层 SVG 一起交给 WebKit，各渲一张，逐层给出均值与 bbox。
判据：同层均值应接近；若某层差异巨大，说明该层裁切/定位有错。
"""
import base64
import json
import os
import re
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
ORIG = os.path.join(REPO, "svgs", "lit-mountain.svg.orig")
BAKED = os.path.join(REPO, "svgs", "lit-mountain.svg")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
OUTDIR = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/layers"


def layer_svg(svg_text, i):
    """抽出第 i 层（含 defs 与 cu 定义），去掉动画便于静态渲染。"""
    defs = re.search(r"<defs>.*?</defs>", svg_text, re.S)
    if not defs:
        return None
    m = re.search(
        r'<g opacity="([\d.]+)"><g mask="url\(#cm%d\)">(.{0,1500}?)</g></g>' % i,
        svg_text, re.S,
    )
    if not m:
        return None
    op, body = m.group(1), re.sub(r"<animateTransform[^>]*/>", "", m.group(2))
    cu = re.search(r'<g id="cu%d">.*?</g>' % i, svg_text, re.S)
    if not cu:
        return None
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1200">'
        f'{defs.group(0)}{cu.group(0)}'
        f'<g opacity="{op}"><g mask="url(#cm{i})">{body}</g></g></svg>'
    )


def main():
    os.makedirs(OUTDIR, exist_ok=True)
    orig = open(ORIG, encoding="utf-8").read()
    baked = open(BAKED, encoding="utf-8").read()

    tasks = []
    for i in range(8):
        for tag, txt in (("orig", orig), ("baked", baked)):
            s = layer_svg(txt, i)
            if s is None:
                print(f"[warn] {tag} L{i} 抽取失败")
                continue
            tasks.append({"key": f"{tag}_L{i}", "svg": s})

    urls = {t["key"]: "data:image/svg+xml;base64,"
                     + base64.b64encode(t["svg"].encode()).decode()
            for t in tasks}
    print(f"[gen] {len(urls)} 个单层")

    body = f"""
const URLS = {json.dumps(urls)};
const q = {{}};
const notes = [];
const W = 1920, H = 1200;

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

whenReady(async () => {{
  for (const k of Object.keys(URLS)) {{
    const im = new Image();
    const ok = await new Promise((res) => {{
      let d = false;
      const fin = (v) => {{ if (!d) {{ d = true; res(v); }} }};
      im.onload = () => fin(true); im.onerror = () => fin(false);
      setTimeout(() => fin(false), 8000);
      im.src = URLS[k];
    }});
    if (!ok) {{ q[k] = {{ failed: true }}; notes.push(k + ": 加载失败"); continue; }}
    await new Promise((r) => setTimeout(r, 200));
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const g = c.getContext("2d", {{ willReadFrequently: true }});
    g.clearRect(0, 0, W, H);
    g.drawImage(im, 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data;
    let sum = 0, y0 = H, y1 = -1, nz = 0;
    for (let y = 0; y < H; y++) {{
      for (let x = 0; x < W; x++) {{
        const a = d[(y * W + x) * 4 + 3];
        sum += a;
        if (a > 2) {{ nz++; if (y < y0) y0 = y; if (y > y1) y1 = y; }}
      }}
    }}
    q[k] = {{
      alpha_mean: Math.round(sum / (W * H) / 255 * 10000) / 100,
      nonzero_pct: Math.round(nz / (W * H) * 10000) / 100,
      y_range: nz ? [y0, y1] : null,
    }};
    notes.push(k + " alpha_mean=" + q[k].alpha_mean + "% nonzero=" +
               q[k].nonzero_pct + "% y=" + JSON.stringify(q[k].y_range));
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}});
"""
    html = ('<!doctype html><meta charset="utf-8"><title>P31</title>'
            f"<script>{body}</script>")
    page = os.path.join(ROOT, "p31-layers.html")
    with open(page, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {page} ({os.path.getsize(page)/1024:.0f} KB)")

    result = os.path.join(ROOT, "p31-result.json")
    if os.path.exists(result):
        os.remove(result)
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "serve.py"), "p31"],
                           cwd=ROOT, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
    time.sleep(1.5)
    env = dict(os.environ, DISPLAY=os.environ.get("DISPLAY", ":1"), GDK_BACKEND="x11")
    mb = subprocess.Popen([MB, "http://127.0.0.1:8971/p31-layers.html"],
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
        print("\n=== 逐层（WebKit 渲染）===")
        q = data["q"]
        for i in range(8):
            a = q.get(f"orig_L{i}", {})
            b = q.get(f"baked_L{i}", {})
            print(f" L{i}: orig mean={a.get('alpha_mean')}% y={a.get('y_range')}"
                  f"  |  baked mean={b.get('alpha_mean')}% y={b.get('y_range')}")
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