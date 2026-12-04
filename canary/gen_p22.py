#!/usr/bin/env python3
"""P22：feTurbulence × 动画 的最小合成归因实验。

用几百字节的合成 SVG 复现 lit-mountain 的结构，变量完全可控。
要分辨的是三件事，它们对应三种完全不同的修法：

  A 静态 feTurbulence 满幅       → 滤镜本身贵不贵（一次性光栅化）
  B feTurbulence + 该元素自己动画 → 滤镜是否被迫逐帧重算（现状怀疑点）
  C feTurbulence + **父级**动画   → 滤镜结果能否被缓存后整层平移
  D 纯色 + 同款动画               → 排除滤镜后的重绘底色成本

判据：
  若 B 慢而 C 快 ⇒ 修法是把动画提到**外层 g**，让滤镜结果被缓存复用。
  若 B、C 都慢     ⇒ 只要大面积元素在动就会重算，必须换实现（预渲染位图）。
  若 A 慢          ⇒ 滤镜静态光栅化就很贵，得降 numOctaves。
"""
import base64
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "p22-turb.html")

# 满幅矩形 = 1920x1200（与 lit-mountain 构图空间一致）
RECT = '<rect x="0" y="0" width="1920" height="1200"'


def svg(body: str, defs: str = "") -> str:
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1200" '
        f'viewBox="0 0 1920 1200">{defs}{body}</svg>'
    )


TURB = (
    '<filter id="t" x="0%" y="0%" width="100%" height="100%">'
    '<feTurbulence type="fractalNoise" baseFrequency="0.003" numOctaves="6" seed="12" result="n"/>'
    '<feColorMatrix in="n" type="matrix" '
    'values="0 0 0 0 0.92 0 0 0 0 0.96 0 0 0 0 0.94 4.2 0 0 0 -2.46"/>'
    "</filter>"
)


def main():
    v = {}

    # A：静态（滤镜只算一次）
    v["A_static_turb"] = svg(f'<g>{RECT} filter="url(#t)"/></g>', TURB)

    # B：动画直接作用在带 filter 的元素上（现状：rect 上挂 filter + 外层 g 动画）
    v["B_anim_on_filtered_el"] = svg(
        f'<g>{RECT} filter="url(#t)">'
        '<animateTransform attributeName="transform" type="translate" '
        'from="-400 0" to="400 0" dur="20s" repeatCount="indefinite"/>'
        "</rect></g>",
        TURB,
    )

    # C：动画在**父级 g** 上，滤镜挂在子元素（滤镜结果理论可缓存后整层平移）
    v["C_anim_on_parent"] = svg(
        '<g><animateTransform attributeName="transform" type="translate" '
        'from="-400 0" to="400 0" dur="20s" repeatCount="indefinite"/>'
        f'{RECT} filter="url(#t)"/></g>',
        TURB,
    )

    # D：无滤镜，只测「大面积元素平移」的底色成本
    v["D_plain_anim"] = svg(
        '<g><animateTransform attributeName="transform" type="translate" '
        'from="-400 0" to="400 0" dur="20s" repeatCount="indefinite"/>'
        f'{RECT} fill="#3a5560"/></g>'
    )

    # E：低阶湍流 + 元素自身动画（检验 numOctaves 是否是主因）
    TURB_LOW = TURB.replace('numOctaves="6"', 'numOctaves="2"')
    v["E_turb2_anim"] = svg(
        f'<g>{RECT} filter="url(#t)">'
        '<animateTransform attributeName="transform" type="translate" '
        'from="-400 0" to="400 0" dur="20s" repeatCount="indefinite"/>'
        "</rect></g>",
        TURB_LOW,
    )

    ORDER = ["A_static_turb", "B_anim_on_filtered_el", "C_anim_on_parent",
             "D_plain_anim", "E_turb2_anim"]
    urls = {
        k: "data:image/svg+xml;base64," + base64.b64encode(v[k].encode()).decode()
        for k in ORDER
    }
    print(f"[gen] {len(ORDER)} 变体，每档 <? {max(len(u) for u in urls.values())/1024:.1f} KB")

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
        resolve({{ fps: Math.round(1000/mean*10)/10,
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
    html = f"""<!doctype html><meta charset="utf-8"><title>P22</title>
<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()