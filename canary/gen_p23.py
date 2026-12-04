#!/usr/bin/env python3
"""P23：修复方案验证 —— 把云层噪声"烘"进一张预渲染位图。

思路：feTurbulence 的图案是**静态**的（只有 mask 与 translate 在动），
所以完全可以离线烘成 PNG，再在 SVG 里用 <image> 引用。
这样动画只剩 transform 位移，滤镜链里不再有逐帧重算的项。

本探针验证三档：
  baked_static     预烘位图，无动画（基线）
  baked_anim       预烘位图 + 同款 translate 动画（目标方案）
  baked_anim_x8    8 层预烘位图同时动画（最接近真实负载）

判据：baked_anim_x8 若能稳定在高帧率，方案成立。
"""
import base64
import json
import os
import subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "p23-baked.html")
TMP = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/p23"
REPO = "/wdata/wy/liquidio"

# 与 lit-mountain cf0 完全一致的参数
TURB_SVG = """<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1200">
<defs><filter id="t" x="0%" y="0%" width="100%" height="100%">
<feTurbulence type="fractalNoise" baseFrequency="0.003" numOctaves="6" seed="12" result="n"/>
<feColorMatrix in="n" type="matrix"
 values="0 0 0 0 0.92 0 0 0 0 0.96 0 0 0 0 0.94 4.2 0 0 0 -2.46"/>
</filter></defs>
<rect x="0" y="0" width="1920" height="1200" filter="url(#t)"/>
</svg>"""


def bake():
    """用 ImageMagick/rsvg 把 feTurbulence 渲染成 PNG。"""
    os.makedirs(TMP, exist_ok=True)
    src = os.path.join(TMP, "turb.svg")
    png = os.path.join(TMP, "turb.png")
    with open(src, "w", encoding="utf-8") as f:
        f.write(TURB_SVG)
    # ImageMagick 内置 rsvg/inkscape 委托都能处理 feTurbulence
    r = subprocess.run(
        ["magick", "-background", "none", src, png],
        capture_output=True, text=True,
    )
    if not os.path.exists(png):
        raise SystemExit(f"烘焙失败: {r.stderr[:400]}")
    return png


def main():
    png = bake()
    size = os.path.getsize(png)
    b64 = base64.b64encode(open(png, "rb").read()).decode()
    img_url = f"data:image/png;base64,{b64}"
    print(f"[bake] {png} -> {size/1024:.0f} KB")

    def doc(inner, w=1920, h=1200):
        return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
                f'viewBox="0 0 {w} {h}">{inner}</svg>')

    def image_tag(x=0, y=0, w=1920, h=1200):
        return (f'<image x="{x}" y="{y}" width="{w}" height="{h}" '
                f'preserveAspectRatio="none" href="{img_url}"/>')

    ANIM = ('<animateTransform attributeName="transform" type="translate" '
            'from="-400 0" to="400 0" dur="20s" repeatCount="indefinite"/>')

    v = {}
    v["baked_static"] = doc(f'<g>{image_tag()}</g>')
    v["baked_anim"] = doc(f'<g>{ANIM}{image_tag()}</g>')
    # 8 层叠加（模拟真实负载；每层不同上下位置避免完全重合）
    layers = "".join(
        f'<g><animateTransform attributeName="transform" type="translate" '
        f'from="-400 0" to="400 0" dur="{20+i*2}s" repeatCount="indefinite"/>'
        f'{image_tag(y=i*20)}</g>'
        for i in range(8)
    )
    v["baked_anim_x8"] = doc(layers)

    ORDER = list(v)
    urls = {
        k: "data:image/svg+xml;base64," + base64.b64encode(v[k].encode()).decode()
        for k in ORDER
    }
    print(f"[gen] {len(ORDER)} 变体；最重一档 base64 {max(len(u) for u in urls.values())/1024/1024:.1f} MB")

    body = f"""
const URLS = {json.dumps(urls)};
const ORDER = {json.dumps(ORDER)};
const q = {{}}, notes = [];
const DURATION = 1500, WARMUP = 600;

function sampleRaf(duration) {{
  return new Promise((resolve) => {{
    const gaps = [];
    let last = performance.now(), start = last, warmed = false;
    function tick(now) {{
      const d = now - last; last = now;
      if (!warmed) {{ if (now - start >= WARMUP) {{ warmed = true; start = now; }} }}
      else gaps.push(d);
      if (now - start >= duration) {{
        gaps.sort((a, b) => a - b);
        const pick = (p) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] || 0;
        const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
        resolve({{ fps: Math.round(1000/mean*10)/10, p95: Math.round(pick(0.95)*10)/10,
                   jankPct: Math.round(gaps.filter(g=>g>33).length/Math.max(1,gaps.length)*1000)/10 }});
      }}
      requestAnimationFrame(tick);
    }}
    requestAnimationFrame(tick);
  }});
}}

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

whenReady(async () => {{
  const stage = document.createElement("div");
  stage.style.cssText = "position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;background:#000";
  document.body.appendChild(stage);
  for (const key of ORDER) {{
    stage.textContent = "";
    const img = document.createElement("img");
    img.style.cssText = "width:100%;height:100%;object-fit:cover";
    img.src = URLS[key];
    stage.appendChild(img);
    await new Promise((res) => {{ img.complete ? res() : (img.onload = res); img.onerror = res; }});
    await new Promise((r) => setTimeout(r, 300));
    q[key] = await sampleRaf(DURATION);
    notes.push(key + ": " + q[key].fps + "fps p95=" + q[key].p95 + "ms jank=" + q[key].jankPct + "%");
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = f"""<!doctype html><meta charset="utf-8"><title>P23</title>
<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)/1024/1024:.1f} MB)")


if __name__ == "__main__":
    main()