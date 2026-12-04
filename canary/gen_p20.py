#!/usr/bin/env python3
"""P20：定位 lit-mountain.svg 里「哪个动画触发滤镜重算」。

P19 已证明：动画一停就 120fps，说明是「动画 × feTurbulence」的组合。
本探针把 8 层云逐个恢复动画，其余全部静态，测出各自的帧成本 ——
这样修的时候能明确知道「哪些必须改、哪些可以留」。

变体：
  static       全部动画移除（基线）
  cloud0..7    只恢复第 N 层云的 translate 动画
  grain_only   只恢复 grain 的 opacity 动画（grain 也带 feTurbulence）
  fog_only     只恢复雾层的 translate（不带 feTurbulence，应用来做对照）
  all_clouds   恢复全部 8 层云（不带 grain/fog）
  full         原图
"""
import base64
import json
import os
import re

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = "/wdata/wy/liquidio"
OUT = os.path.join(ROOT, "p20-attrib.html")
SRC = os.path.join(REPO, "svgs", "lit-mountain.svg")

# 云层动画：from="-3840 0" to="0 0"（镜像平铺位移）
CLOUD_ANIM = re.compile(
    r'<animateTransform\b[^>]*type="translate"[^>]*from="-3840 0"[^>]*/>'
)
# grain 的 opacity 动画
OPACITY_ANIM = re.compile(r'<animate\b[^>]*attributeName="opacity"[^>]*/>')
# 其它 translate（雾层等，带 values/keySplines）
OTHER_TRANS = re.compile(
    r'<animateTransform\b[^>]*type="translate"(?![^>]*from="-3840 0")[^>]*/>'
)


def data_url(raw: str) -> str:
    return "data:image/svg+xml;base64," + base64.b64encode(raw.encode()).decode()


def main():
    raw = open(SRC, encoding="utf-8").read()

    clouds = CLOUD_ANIM.findall(raw)
    print(f"[info] 云层动画 {len(clouds)} 个, opacity 动画 {len(OPACITY_ANIM.findall(raw))} 个, "
          f"其它 translate {len(OTHER_TRANS.findall(raw))} 个")

    base = CLOUD_ANIM.sub("", raw)
    base = OPACITY_ANIM.sub("", base)
    base = OTHER_TRANS.sub("", base)

    variants = {"static": base}

    # 逐个恢复云层动画：把第 N 个动画插回它在原图里的位置
    # 简化做法：在 base 上，按原顺序把前 N+1 个云动画补回
    def restore_clouds(n: int) -> str:
        out = base
        it = iter(clouds)
        # 在静态版里，每个 <g id="cuX"><rect .../></g> 的 rect 后插入对应动画
        def put(m):
            i = put.i
            put.i += 1
            if i < n:
                return m.group(0) + clouds[i]
            return m.group(0)
        put.i = 0
        return re.sub(r'(<g id="cu\d+"><rect[^>]*/>)', put, out)

    for i in range(len(clouds)):
        variants[f"cloud{i}"] = restore_clouds(i + 1)
    if clouds:
        variants["all_clouds"] = restore_clouds(len(clouds))

    # grain 的 opacity 动画单独测
    grain_anim = OPACITY_ANIM.search(raw)
    if grain_anim:
        target = re.search(r'<rect[^>]*filter="url\(#grain\)"[^>]*/>', raw)
        if target:
            v = base.replace(target.group(0), target.group(0) + grain_anim.group(0), 1)
            variants["grain_only"] = v

    # 雾层 translate 单独测（对照：不带 feTurbulence 的动画）
    other = OTHER_TRANS.findall(raw)
    if other:
        idx = base.find('<g filter="url(#fogBlur)"')
        if idx > 0:
            head = base.find('>', idx) + 1
            variants["fog_only"] = base[:head] + other[0] + base[head:]

    variants["full"] = raw

    ORDER = ["static"] + [f"cloud{i}" for i in range(len(clouds))] + \
            ["all_clouds", "grain_only", "fog_only", "full"]
    ORDER = [k for k in ORDER if k in variants]

    urls = {k: data_url(variants[k]) for k in ORDER}
    print(f"[info] 生成 {len(ORDER)} 个变体")

    body = f"""
const URLS = {json.dumps(urls)};
const ORDER = {json.dumps(ORDER)};
const notes = [];
const q = {{}};
const DURATION = 2200;
const WARMUP = 600;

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
      }} else gaps.push(d);
      if (now - start >= duration) {{
        gaps.sort((a, b) => a - b);
        const pick = (p) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] || 0;
        const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
        resolve({{
          fps: Math.round(1000 / mean * 10) / 10,
          p50: Math.round(pick(0.5) * 10) / 10,
          p95: Math.round(pick(0.95) * 10) / 10,
          jankPct: Math.round(gaps.filter((g) => g > 33).length / Math.max(1, gaps.length) * 1000) / 10,
        }});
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
    img.style.cssText = "width:100%;height:100%;object-fit:cover;object-position:center";
    img.src = URLS[key];
    stage.appendChild(img);
    await new Promise((res) => {{ img.complete ? res() : (img.onload = res); img.onerror = res; }});
    await new Promise((r) => setTimeout(r, 300));
    q[key] = await sampleRaf(DURATION);
  }}

  for (const k of ORDER) notes.push(k + ": " + q[k].fps + "fps p95=" + q[k].p95 + "ms jank=" + q[k].jankPct + "%");

  fetch("/probe-result.json", {{
    method: "POST", body: JSON.stringify({{ ok: true, q, notes }}),
  }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{
    method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}),
  }});
}});
"""
    html = f"""<!doctype html><meta charset="utf-8"><title>P20 动画归因</title>
<style>html,body{{margin:0;background:#111}}</style><script>{body}</script>"""
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()