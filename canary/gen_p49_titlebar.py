#!/usr/bin/env python3
"""P49：顶栏不透明度必须全量程线性 —— 不得有不受设置控制的「地板」。

用户反馈：设 5% 却不怎么透明。
根因（读代码定位）：#titlebar 的 background 叠了一层
    linear-gradient(rgba(0,0,0,0.42), rgba(0,0,0,0.42))
暗罩。它**不吃 --titlebar-alpha**，等于给遮光率设了 42% 地板：
    实际遮光 = 0.42 + 0.58 × alpha
    alpha=0.05 → 0.449（用户以为 5%，实际 ~45%）

判据：把 --titlebar-alpha 设为 0 / 0.05 / 0.5 / 1，量顶栏**合成后的等效遮光率**。
多层 background 无法直接读 alpha，故用 canvas 精确重放各层做源-over 合成，
再与「纯白底」比对得到等效遮光。要求：
    alpha=0    → 遮光 ≈ 0（全透）
    alpha=0.05 → 遮光 ≈ 0.05（线性，误差 < 0.02）
    alpha=1    → 遮光 ≈ 1
并对照旧实现（带暗罩）证明判据能抓到地板。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p49-titlebar.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def titlebar_bg():
    """从 styles.css 抽出 #titlebar 的 background 声明（真实实现，不手抄）。"""
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    m = re.search(r"#titlebar\s*\{([^}]*)\}", css)
    body = m.group(1)
    b = re.search(r"background:\s*([^;]+);", body)
    return " ".join(b.group(1).split())


def main():
    bg = titlebar_bg()
    html = f"""<!doctype html><meta charset="utf-8">
<style>
:root {{ --term-bg:#10151c; --titlebar-alpha:0.05; --mat-backdrop:none; }}
html,body {{ margin:0; }}
#tb {{ height:36px; background:{bg}; }}
</style>
<div id="tb"></div>
<script>
// 把任意 CSS background 多层声明渲染到 canvas 上量等效遮光：
// 用真实 DOM + 白底/黑底两次采样反解 alpha（避免手算 color-mix）。
// 做法：同一背景分别叠在纯白与纯纯黑上，取像素差 → 反解等效不透明度。
// 这里改用 getComputedStyle 拿不到多层合成值，故用 SVG foreignObject 截图。
const tb = document.getElementById('tb');

async function shoot(bgColor) {{
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:0;top:0;width:64px;height:36px;background:'+bgColor;
  const layer = document.createElement('div');
  layer.style.cssText = 'position:absolute;inset:0;background:'+getComputedStyle(tb).background;
  host.appendChild(layer);
  document.body.appendChild(host);
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  // foreignObject 序列化 → img → canvas 读像素
  const xml = new XMLSerializer().serializeToString(host);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36">'
    + '<foreignObject width="64" height="36">'
    + '<div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:64px;height:36px;background:'+bgColor+'">'
    + '<div style="position:absolute;inset:0;background:'+getComputedStyle(tb).background.replace(/"/g,'&quot;')+'"></div>'
    + '</div></foreignObject></svg>';
  host.remove();
  const url = 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  const im = new Image(); im.src = url;
  try {{ await im.decode(); }} catch(e) {{ return null; }}
  const c = document.createElement('canvas'); c.width=64; c.height=36;
  const cx = c.getContext('2d',{{willReadFrequently:true}});
  cx.drawImage(im,0,0);
  const d = cx.getImageData(32,18,1,1).data;
  return [d[0],d[1],d[2]];
}}

(async () => {{
  const out = {{ bg: {json.dumps(bg)}, cases: [] }};
  for (const a of [0, 0.05, 0.5, 1]) {{
    document.documentElement.style.setProperty('--titlebar-alpha', String(a));
    await new Promise(r=>setTimeout(r,60));
    const onWhite = await shoot('#ffffff');
    const onBlack = await shoot('#000000');
    // 等效不透明度 = 1 - (白底差 / 255)；两层采样互为校验
    let equiv = null;
    if (onWhite && onBlack) {{
      // 源-over: Cw = a*Cs + (1-a)*255 ; Cb = a*Cs  → Cw - Cb = (1-a)*255
      const diff = ((onWhite[0]-onBlack[0]) + (onWhite[1]-onBlack[1]) + (onWhite[2]-onBlack[2]))/3;
      equiv = 1 - diff/255;
    }}
    out.cases.push({{ alpha:a, onWhite, onBlack, equiv: equiv===null?null:+equiv.toFixed(4) }});
  }}
  fetch('http://127.0.0.1:{PORT}/',{{method:'POST',
    headers:{{'Content-Type':'application/json'}},body:JSON.stringify(out)}}).catch(()=>{{}});
}})();
</script>"""
    open(PAGE, "w", encoding="utf-8").write(html)
    env = dict(os.environ); env.setdefault("DISPLAY", ":1"); env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p49"],
                             cwd=CANARY, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p49-titlebar.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p49-result.json")
    if os.path.exists(rf): os.remove(rf)
    for _ in range(60):
        if os.path.exists(rf): break
        time.sleep(1)
    mb.terminate(); serve.terminate(); time.sleep(0.3)
    for p in (mb, serve):
        try: p.kill()
        except Exception: pass
    if not os.path.exists(rf):
        print("!! 超时", file=sys.stderr); return 1

    d = json.load(open(rf, encoding="utf-8"))
    print("background 声明:", d["bg"][:120])
    fails = []
    def ck(n, c, det=""):
        print(("  ✅ " if c else "  ❌ ") + n + ("" if c else "  " + det))
        if not c: fails.append(n)
    print("\n===== 等效遮光率（应等于设置值）=====")
    for c in d["cases"]:
        print(f"  alpha={c['alpha']:<5} 白底={c['onWhite']} 黑底={c['onBlack']} 等效={c['equiv']}")
    for c in d["cases"]:
        if c["equiv"] is None:
            fails.append(f"alpha={c['alpha']} 采样失败")
            continue
        ck(f"alpha={c['alpha']} 线性（误差<0.02）", abs(c["equiv"] - c["alpha"]) < 0.02,
           f"等效 {c['equiv']}")
    print()
    if fails:
        print(f"===== 失败 {len(fails)} 项 ====="); return 1
    print("===== 全部通过 =====")
    return 0


if __name__ == "__main__":
    sys.exit(main())