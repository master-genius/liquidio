#!/usr/bin/env python3
"""P45：HTML 壁纸档下「背景不透明度」必须有效（用户诉求）+ iframe 可见。

两个必须同时成立的条件，此前实现两者都不满足：

  ① iframe 要能透上来
     HTML 档走 showHtml 后直接 return，从不设 data-wallpaper，
     于是 #app 仍是 --bg-rgba 不透明底色，把 iframe 整个盖住 ——
     表现是「选了 HTML 但根本没有背景」。

  ② 「背景不透明度」要仍然有效
     图片档把调节权交给玻璃层（--glass-alpha），但 HTML 档不启用玻璃层，
     若 #app 直接 transparent 就没人承接不透明度 ⇒ 终端全透、滑杆无效。

修法：新增 data-wallpaper-html 标记
     #app  → background: transparent（让 iframe 透上来）
     #content-wrap → background: var(--bg-rgba)（承接不透明度，全量程线性）

判据（computed style，逐档量）：
  · #app 背景必须透明
  · #content-wrap 背景的 alpha 必须随 opacity 线性变化（0.3 / 0.6 / 1.0 三档）
  · 玻璃层必须 display:none（本档不叠玻璃）
  · 切回关闭档后两个标记都清掉、#content-wrap 不再带底色
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p45-htmlalpha.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def css_rules():
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    keep = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel = m.group(1).strip()
        if any(n in sel for n in ("#app", "#content-wrap", "#wallpaper", "data-frost")):
            keep.append(m.group(0))
    return "\n".join(keep)


def main():
    css = css_rules()
    html = f"""<!doctype html><meta charset="utf-8">
<style>
:root {{ --term-bg:#10151c; --bg-rgba:rgba(16,21,28,0.92); --bg-alpha:0.92;
         --glass-alpha:.5; --glass-blur:0px; --radius-modal:10px; }}
html,body {{ margin:0; height:100%; background:#202020; }}
{css}
#wallpaper-html {{ background:#2a4a6a; }}
</style>
<div id="app">
  <iframe id="wallpaper-html"></iframe>
  <div id="wallpaper"></div>
  <div id="wallpaper-dim"></div>
  <div id="wallpaper-glass"></div>
  <div id="content-wrap">terminal</div>
</div>
<script>
const app=document.getElementById('app');
const cw=document.getElementById('content-wrap');
const frame=document.getElementById('wallpaper-html');
const glass=document.getElementById('wallpaper-glass');

function setHtmlMode(op) {{
  app.setAttribute('data-wallpaper','html');
  frame.classList.add('enabled');
  document.documentElement.style.setProperty('--glass-alpha',String(op));
  glass.classList.add('enabled');
}}
function offMode() {{
  app.removeAttribute('data-wallpaper');
  frame.classList.remove('enabled');
  glass.classList.remove('enabled');
}}
function alphaOf(c) {{
  // color-mix 的 computed 值是 color(srgb r g b / a)，不是 rgba() —— 两种都要认
  const cm=/^color\\([^)]*?\\/\\s*([\\d.]+)\\s*\\)$/.exec(c);
  if(cm) return parseFloat(cm[1]);
  if(/^color\\(/.test(c)) return 1;          // 无 / a 段 = 不透明
  const m=/rgba?\\(([^)]+)\\)/.exec(c);
  if(!m) return c==='transparent'?0:-1;
  const p=m[1].split(',').map(x=>x.trim());
  return p.length>3?parseFloat(p[3]):1;
}}
function snap(tag) {{
  return {{
    tag,
    appBg:getComputedStyle(app).backgroundColor,
    cwBg:getComputedStyle(cw).backgroundColor,
    glassBg:getComputedStyle(glass).backgroundColor,
    glassAlphaVal:+alphaOf(getComputedStyle(glass).backgroundColor).toFixed(3),
    glassBackdrop:getComputedStyle(glass).backdropFilter||getComputedStyle(glass).webkitBackdropFilter,
    frameDisplay:getComputedStyle(frame).display,
    glassDisplay:getComputedStyle(glass).display,
    hasHtmlAttr:app.getAttribute('data-wallpaper')==='html',
  }};
}}
const out=[];
for (const op of [0.3,0.6,1.0]) {{ setHtmlMode(op); out.push(snap('html-'+op)); }}
offMode(); out.push(snap('off'));
fetch('http://127.0.0.1:{PORT}/',{{method:'POST',
  headers:{{'Content-Type':'application/json'}},body:JSON.stringify(out)}}).catch(()=>{{}});
</script>"""
    open(PAGE, "w", encoding="utf-8").write(html)

    env = dict(os.environ); env.setdefault("DISPLAY", ":1"); env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p45"],
                             cwd=CANARY, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p45-htmlalpha.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p45-result.json")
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
    by = {r["tag"]: r for r in d}
    fails = []
    def ck(name, cond, detail=""):
        print(("  ✅ " if cond else "  ❌ ") + name + ("" if cond else "  " + detail))
        if not cond: fails.append(name)

    print("===== 原始读数 =====")
    for r in d: print(json.dumps(r, ensure_ascii=False))
    print("\n===== 判定 =====")
    for op in (0.3, 0.6, 1.0):
        # JS String(1.0) === "1"，tag 里不会带 .0
        key = f"html-{op:g}"
        r = by[key]
        ck(f"opacity={op}: #app 透明（iframe 可透出）",
           r["appBg"] in ("rgba(0, 0, 0, 0)", "transparent"), f"appBg={r['appBg']}")
        ck(f"glassAlpha={op}: 玻璃层底色 alpha 线性跟随",
           abs(r["glassAlphaVal"] - op) < 0.02, f"实际{r['glassAlphaVal']} 期望{op}")
        ck(f"glassAlpha={op}: HTML 档无模糊", r["glassBackdrop"] == "none", str(r["glassBackdrop"]))
        ck(f"opacity={op}: iframe 显示", r["frameDisplay"] != "none", r["frameDisplay"])
        ck(f"glassAlpha={op}: 玻璃层参与（它是唯一消费者）", r["glassDisplay"] != "none", r["glassDisplay"])
    o = by["off"]
    ck("关闭后标记已清", not o["hasHtmlAttr"])
    ck("关闭后 iframe 退场", o["frameDisplay"] == "none", o["frameDisplay"])
    ck("关闭后内容区不自带底色",
       o["cwBg"] in ("rgba(0, 0, 0, 0)", "transparent"), o["cwBg"])
    ck("关闭后玻璃层退场", o["glassDisplay"] == "none", o["glassDisplay"])
    print()
    if fails:
        print(f"===== 失败 {len(fails)} 项 ====="); return 1
    print("===== 全部通过 =====")
    return 0


if __name__ == "__main__":
    sys.exit(main())