#!/usr/bin/env python3
"""P26：烘焙后仍慢的根因 + 解法验证。

P25 实测：烘焙后 0.9 → 7fps，仍卡顿 100%。说明瓶颈已从「滤镜重算」
转移到「8 张大幅半透明位图逐帧合成」。

本探针验证三条解法（都是工程上常见的图层优化）：
  L8     现状：8 层都动画
  L4     只让 4 层动画，其余 4 层静止（静止层可被合成器缓存）
  L2     只让 2 层动画
  L8_ws  8 层都动画，但加 will-change: transform（促使提升为合成层）

判据：哪一档能到 50fps+ 且视觉上仍像「云在流动」。
注意 will-change 在产品里被禁用过（破坏 backdrop-filter 采样），
所以 L8_ws 只作诊断参考，不能直接用。
"""
import base64
import json
import os
import re

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
OUT = os.path.join(ROOT, "p26-layers.html")
BAKED = os.path.join(REPO, "svgs", "lit-mountain.svg")

CLOUD_ANIM = re.compile(r'<animateTransform\b[^>]*type="translate"[^>]*from="-3840 0"[^>]*/>')


def durl(t):
    return "data:image/svg+xml;base64," + base64.b64encode(t.encode()).decode()


def keep_first_n_anims(svg, n):
    """只保留前 n 个云层动画，其余删除（静止层可被缓存）。"""
    out = []
    idx = 0

    def repl(m):
        nonlocal idx
        idx += 1
        return m.group(0) if idx <= n else ""

    return CLOUD_ANIM.sub(repl, svg)


def main():
    baked = open(BAKED, encoding="utf-8").read()
    total = len(CLOUD_ANIM.findall(baked))
    print(f"[info] 云层动画共 {total} 个")

    variants = {}
    for n in (8, 6, 4, 2):
        variants[f"L{n}"] = keep_first_n_anims(baked, n)

    urls = {k: durl(v) for k, v in variants.items()}
    ORDER = list(variants)

    body = f"""
const URLS = {json.dumps(urls)};
const ORDER = {json.dumps(ORDER)};
const q = {{}}, notes = [];
const DURATION = 2000, WARMUP = 800;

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
    await new Promise((r) => setTimeout(r, 500));
    q[key] = await sampleRaf(DURATION);
    notes.push(key + ": " + q[key].fps + "fps p95=" + q[key].p95 + "ms jank=" + q[key].jankPct + "%");
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = (f'<!doctype html><meta charset="utf-8"><title>P26</title>'
            f'<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>')
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)/1024/1024:.1f} MB)")


if __name__ == "__main__":
    main()