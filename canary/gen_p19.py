#!/usr/bin/env python3
"""P19：壁纸 SVG 的真实渲染成本归因。

要回答（用户反馈 lit-mountain.svg 非常耗性能）：
  Q1 整图动画时的帧成本（rAF 间隔 P50/P95）
  Q2 把云层滤镜**静态化**（不再动画）能省多少
  Q3 把 feTurbulence 换成纯色/渐变能省多少（= 滤镜本身的绝对成本）
  Q4 仅保留静态、无滤镜的版本是多少（= 几何本身的成本）

方法：同页面依次挂载 4 个变体，每个跑固定时长采样 rAF 间隔。
判据是**相对差异**（同一台机器、同一时刻、同一引擎），绝对值仅供参考。
这是本机无 WM 环境下唯一可靠的测法（不能用截图）。
"""
import base64
import json
import os
import re

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = "/wdata/wy/liquidio"
OUT = os.path.join(ROOT, "p19-perf.html")
SRC = os.path.join(REPO, "svgs", "lit-mountain.svg")


def data_url(raw: str) -> str:
    b = base64.b64encode(raw.encode("utf-8")).decode()
    return f"data:image/svg+xml;base64,{b}"


def main():
    raw = open(SRC, encoding="utf-8").read()

    # ---- 变体 B：去掉全部 animate/animateTransform（静态图，滤镜仍在） ----
    no_anim = re.sub(r"<animate(Transform)?\b[^>]*/>", "", raw)

    # ---- 变体 C：在 B 的基础上，把 feTurbulence 换成纯色（滤镜结构保留） ----
    def strip_turb(text):
        # 把 <feTurbulence .../> 换成一块纯色 feFlood，保持滤镜链可用
        return re.sub(
            r"<feTurbulence\b[^>]*/>",
            '<feFlood flood-color="#8899a0" flood-opacity="0.55" result="n"/>',
            text,
        )

    no_turb = strip_turb(no_anim)

    # ---- 变体 D：B 的基础上，把所有 filter 引用摘掉（纯几何） ----
    no_filter = re.sub(r'\sfilter="url\(#[^)]+\)"', "", no_anim)

    variants = {
        "A_full_animated": raw,
        "B_no_animation": no_anim,
        "C_no_turbulence": no_turb,
        "D_no_filter": no_filter,
    }
    urls = {k: data_url(v) for k, v in variants.items()}
    sizes = {k: len(v) for k, v in variants.items()}

    body = f"""
const URLS = {json.dumps(urls)};
const SIZES = {json.dumps(sizes)};

const notes = [];
const q = {{}};
const ORDER = ["A_full_animated", "B_no_animation", "C_no_turbulence", "D_no_filter"];
const DURATION = 2600;   // 每个变体采样时长 ms
const WARMUP = 700;      // 预热丢弃，避开首次光栅化

function sampleRaf(duration) {{
  return new Promise((resolve) => {{
    const gaps = [];
    let last = performance.now();
    let start = last;
    let warmed = false;
    function tick(now) {{
      const d = now - last;
      last = now;
      if (!warmed) {{
        if (now - start >= WARMUP) {{ warmed = true; start = now; }}
      }} else {{
        gaps.push(d);
      }}
      if (now - start >= duration) {{
        gaps.sort((a, b) => a - b);
        const pick = (p) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] || 0;
        const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
        resolve({{
          frames: gaps.length,
          fps: Math.round(1000 / mean * 10) / 10,
          p50: Math.round(pick(0.5) * 10) / 10,
          p95: Math.round(pick(0.95) * 10) / 10,
          max: Math.round(gaps[gaps.length - 1] * 10) / 10,
          // 卡顿帧占比：>2 帧预算(33ms)的比例，最能反映"卡"的体感
          jankPct: Math.round(gaps.filter((g) => g > 33).length / Math.max(1, gaps.length) * 1000) / 10,
        }});
      }}
      requestAnimationFrame(tick);
    }}
    requestAnimationFrame(tick);
  }});
}}

// 等 DOM 就绪再动：脚本放在 head 里时 document.body 还是 null（踩过）
function whenReady(fn) {{
  if (document.readyState === "loading") {{
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  }} else {{
    fn();
  }}
}}

whenReady(async () => {{
  // 容器固定 1280x800（与默认窗口同量级），COVER 行为与产品一致
  const stage = document.createElement("div");
  stage.style.cssText = "position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;background:#000";
  document.body.appendChild(stage);

  for (const key of ORDER) {{
    stage.textContent = "";
    const img = document.createElement("img");
    img.style.cssText = "width:100%;height:100%;object-fit:cover;object-position:center";
    img.src = URLS[key];
    stage.appendChild(img);
    // 等解码完成，否则测的是空白页
    await new Promise((res) => {{ img.complete ? res() : (img.onload = res); img.onerror = res; }});
    await new Promise((r) => setTimeout(r, 350)); // 让首帧光栅化落定
    q[key] = await sampleRaf(DURATION);
    q[key].bytes = SIZES[key];
  }}

  // 归因：以 A 为基准算各变体的节省比例
  const a = q.A_full_animated;
  for (const key of ORDER.slice(1)) {{
    const v = q[key];
    q[key].jank_reduction_pct = a.jankPct > 0
      ? Math.round((a.jankPct - v.jankPct) / a.jankPct * 1000) / 10 : null;
    q[key].fps_gain = Math.round((v.fps - a.fps) * 10) / 10;
  }}

  notes.push("A 全动画: " + a.fps + "fps, p95=" + a.p95 + "ms, 卡顿帧 " + a.jankPct + "%");
  notes.push("B 去动画(滤镜留): " + q.B_no_animation.fps + "fps, 卡顿帧 " + q.B_no_animation.jankPct + "%");
  notes.push("C 去湍流(动画留? 否): " + q.C_no_turbulence.fps + "fps, 卡顿帧 " + q.C_no_turbulence.jankPct + "%");
  notes.push("D 去全部滤镜: " + q.D_no_filter.fps + "fps, 卡顿帧 " + q.D_no_filter.jankPct + "%");

  fetch("/probe-result.json", {{
    method: "POST",
    body: JSON.stringify({{ ok: true, q, notes }}),
  }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{
    method: "POST",
    body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}),
  }});
}});
"""

    html = f"""<!doctype html><meta charset="utf-8">
<title>P19 壁纸渲染成本归因</title>
<style>html,body{{margin:0;background:#111}}</style>
<script>{body}</script>
"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)} bytes)")
    for k, v in sizes.items():
        print(f"  {k}: {v/1024:.0f} KB")


if __name__ == "__main__":
    main()