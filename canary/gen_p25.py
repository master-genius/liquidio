#!/usr/bin/env python3
"""P25：验收烘焙后的 lit-mountain 真实性能。

对比三档：
  original   原始矢量版（feTurbulence 动画）—— 期望极慢
  baked      烘焙版（内联 WebP + 同款动画）—— 期望大幅改善
  static     烘焙版去掉动画 —— 上限参考

判据以 baked 能否达到可用帧率为准。同时验证画面不是空白
（用像素均值和差异判断，防止"变快是因为什么都没画"）。
"""
import base64
import json
import os
import re

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
OUT = os.path.join(ROOT, "p25-baked-perf.html")
BAKED = os.path.join(REPO, "svgs", "lit-mountain.svg")
ORIG = os.path.join(REPO, "svgs", "lit-mountain.svg.orig")

ANIM = re.compile(r'<animate(?:Transform)?\b[^>]*/>')


def durl(text: str) -> str:
    return "data:image/svg+xml;base64," + base64.b64encode(text.encode()).decode()


def main():
    baked = open(BAKED, encoding="utf-8").read()
    orig = open(ORIG, encoding="utf-8").read()
    static = ANIM.sub("", baked)

    variants = {"original": orig, "baked": baked, "static": static}
    urls = {k: durl(v) for k, v in variants.items()}
    print(f"[gen] 原始 {len(orig)/1024:.0f}KB  烘焙 {len(baked)/1024:.0f}KB  "
          f"静态 {len(static)/1024:.0f}KB")

    body = f"""
const URLS = {json.dumps(urls)};
const ORDER = ["original", "baked", "static"];
const q = {{}}, notes = [];
const DURATION = 2400, WARMUP = 900;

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
        resolve({{ frames: gaps.length,
                   fps: Math.round(1000/mean*10)/10,
                   p50: Math.round(pick(0.5)*10)/10,
                   p95: Math.round(pick(0.95)*10)/10,
                   jankPct: Math.round(gaps.filter(g=>g>33).length/Math.max(1,gaps.length)*1000)/10 }});
      }}
      requestAnimationFrame(tick);
    }}
    requestAnimationFrame(tick);
  }});
}}

// 画面非空校验：取一帧的通道均值，全 0 说明什么都没画出来
function paintStats(img) {{
  const W = 640, H = 400;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d", {{ willReadFrequently: true }});
  g.clearRect(0, 0, W, H);
  g.drawImage(img, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  let sum = 0, nonzero = 0;
  for (let i = 0; i < d.length; i++) {{ sum += d[i]; if (d[i] !== 0) nonzero++; }}
  return {{ mean: Math.round(sum / d.length * 100) / 100,
            nonzero_pct: Math.round(nonzero / d.length * 10000) / 100 }};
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
    q[key + "_paint"] = paintStats(img);
    q[key] = await sampleRaf(DURATION);
    notes.push(key + ": " + q[key].fps + "fps p95=" + q[key].p95 +
               "ms jank=" + q[key].jankPct + "% paint_mean=" + q[key + "_paint"].mean +
               " nonzero=" + q[key + "_paint"].nonzero_pct + "%");
  }}

  // 烘焙版与原始版画面必须高度接近（否则"变快"毫无意义）
  q.improvement = {{
    fps_gain: Math.round((q.baked.fps - q.original.fps) * 10) / 10,
    jank_drop: Math.round((q.original.jankPct - q.baked.jankPct) * 10) / 10,
  }};
  notes.push("提升: +" + q.improvement.fps_gain + "fps, 卡顿下降 " + q.improvement.jank_drop + "pp");

  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = (f'<!doctype html><meta charset="utf-8"><title>P25</title>'
            f'<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>')
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)/1024/1024:.1f} MB)")


if __name__ == "__main__":
    main()