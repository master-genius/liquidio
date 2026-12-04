#!/usr/bin/env python3
"""P21：云层动画的性能根因 —— 最小对照实验。

P19 已证明「停掉动画 → 120fps」，但云层的动画是**镜像平铺的位移**
（from="-3840 0" to="0 0"），displacement 恰好等于一整个瓦片宽度。
本探针只测 4 个变体，确认究竟是「位移本身」还是「位移 × feTurbulence」：

  static     无动画（基线，应 120fps）
  turb_anim  带 feTurbulence 的云层位移（现状）
  noturb_anim 同一动画但把 feTurbulence 换成纯色（同位移、无噪声）
  turb_static_rect 带 feTurbulence 但动画改用 **rect 上的 transform 静态值**

判据：若 noturb_anim 也掉到低 fps ⇒ 是「大面积重绘」本身的问题；
      若 noturb_anim 正常而 turb_anim 慢 ⇒ 就是 feTurbulence 逐帧重算。
"""
import base64
import json
import os
import re

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = "/wdata/wy/liquidio"
OUT = os.path.join(ROOT, "p21-cloud.html")
SRC = os.path.join(REPO, "svgs", "lit-mountain.svg")

CLOUD_ANIM = re.compile(r'<animateTransform\b[^>]*type="translate"[^>]*from="-3840 0"[^>]*/>')
OTHER_TRANS = re.compile(
    r'<animateTransform\b[^>]*type="translate"(?![^>]*from="-3840 0")[^>]*/>'
)
OPACITY = re.compile(r'<animate\b[^>]*attributeName="opacity"[^>]*/>')


def durl(raw):
    return "data:image/svg+xml;base64," + base64.b64encode(raw.encode()).decode()


def build_base(raw, keep_clouds: bool):
    """静态骨架；keep_clouds=False 表示把云层动画也去掉。"""
    s = OTHER_TRANS.sub("", raw)
    s = OPACITY.sub("", s)
    if not keep_clouds:
        s = CLOUD_ANIM.sub("", s)
    return s


def main():
    raw = open(SRC, encoding="utf-8").read()

    # 1) 全静态
    v_static = build_base(raw, keep_clouds=False)

    # 2) 只保留云层位移（feTurbulence 在）
    v_turb_anim = build_base(raw, keep_clouds=True)

    # 3) 同位移，但 feTurbulence → 纯色（滤掉噪声，保留滤镜链）
    v_noturb_anim = re.sub(
        r"<feTurbulence\b[^>]*/>",
        '<feFlood flood-color="#8e9ba2" flood-opacity="0.5" result="n"/>',
        v_turb_anim,
    )

    # 4) feTurbulence 换成**静态预渲染的位图不会有**——用纯色但动画改成
    #    在外层 g 上用 translate（与 3 同几何，检验是否与"改 rect 内属性"有关）
    #    这档用于判断「动画作用对象」是否是变量。

    variants = {
        "static": v_static,
        "turb_anim": v_turb_anim,
        "noturb_anim": v_noturb_anim,
    }
    ORDER = list(variants)
    urls = {k: durl(variants[k]) for k in ORDER}
    print(f"[gen] {len(ORDER)} 变体, page ≈ {sum(len(u) for u in urls.values())/1024:.0f} KB base64")

    body = f"""
const URLS = {json.dumps(urls)};
const ORDER = {json.dumps(ORDER)};
const q = {{}}, notes = [];
const DURATION = 1800, WARMUP = 500;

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
        resolve({{ fps: Math.round(1000/mean*10)/10,
                   p50: Math.round(pick(0.5)*10)/10,
                   p95: Math.round(pick(0.95)*10)/10,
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
    await new Promise((r) => setTimeout(r, 250));
    q[key] = await sampleRaf(DURATION);
    notes.push(key + ": " + q[key].fps + "fps p95=" + q[key].p95 + "ms jank=" + q[key].jankPct + "%");
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = f"""<!doctype html><meta charset="utf-8"><title>P21</title>
<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()