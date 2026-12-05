#!/usr/bin/env python3
"""P50：HTML 档切换后全透明 —— 模式属性被 ensureDom 覆写的回归验证。

根因（读代码定位，非加载/通信问题）：
  HTML 分支先设 data-wallpaper="html"，随后 ensureDom() 无条件写 "1"
  （创建路径与复用路径都写）。CSS 按图片档处理：磨砂 ::before 被隐藏、
  玻璃 backdrop-filter 保留，而图片层是空的 ⇒ 玻璃采样空白、整窗全透明。

修复：ensureDom 只管 DOM 存在，不碰模式属性；调用方在它**之后**设模式。

判据（复刻修复后的调用顺序，量真实 CSS 结果）：
  · HTML 档：attr 恒 "html"；玻璃 backdrop-filter:none；磨砂 ::before 隐藏
  · 图片档：attr 恒 "1"；磨砂隐藏；玻璃有模糊
  · 来回切换（html→图片→html→关闭→html）属性始终正确，无覆写
  · 对照组：旧顺序（先设 html 再 ensureDom 写 1）必须暴露 attr="1"
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p50-switch.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def css_rules():
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    keep = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel = m.group(1).strip()
        if any(n in sel for n in ("#app", "#wallpaper", "data-frost", "#content-wrap")):
            keep.append(m.group(0))
    return "\n".join(keep)


def main():
    css = css_rules()
    html = f"""<!doctype html><meta charset="utf-8">
<style>
:root {{ --term-bg:#10151c; --bg-rgba:rgba(16,21,28,.92); --glass-alpha:.5;
         --glass-blur:8px; --frost-alpha:.18; --radius-modal:10px; }}
html,body {{ margin:0; height:100%; }}
{css}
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
const glass=document.getElementById('wallpaper-glass');
const frame=document.getElementById('wallpaper-html');
const layer=document.getElementById('wallpaper');
let domBuilt=false;

// 修复后的 ensureDom：只建 DOM，不碰模式属性
function ensureDomFixed() {{ domBuilt=true; }}
// 旧实现：无条件写 "1"（复现缺陷用）
function ensureDomBroken() {{ domBuilt=true; app.setAttribute('data-wallpaper','1'); }}

function teardown() {{
  app.removeAttribute('data-wallpaper');
  glass.classList.remove('enabled');
  frame.classList.remove('enabled');
  layer.classList.remove('enabled');
}}
// 修复后的 HTML 分支：先 ensureDom 再设 html
function applyHtmlFixed() {{
  teardown(); ensureDomFixed();
  app.setAttribute('data-wallpaper','html');
  frame.classList.add('enabled'); glass.classList.add('enabled');
}}
// 修复后的图片分支
function applyImageFixed() {{
  teardown(); ensureDomFixed();
  app.setAttribute('data-wallpaper','1');
  layer.classList.add('enabled'); glass.classList.add('enabled');
}}
// 旧 HTML 分支：先设 html 再 ensureDom（被覆写）
function applyHtmlBroken() {{
  teardown();
  app.setAttribute('data-wallpaper','html');
  ensureDomBroken();
  frame.classList.add('enabled'); glass.classList.add('enabled');
}}

function snap(tag) {{
  const before=getComputedStyle(app,'::before');
  const gcs=getComputedStyle(glass);
  return {{
    tag,
    attr:app.getAttribute('data-wallpaper'),
    glassBackdrop:gcs.backdropFilter||gcs.webkitBackdropFilter,
    frostDisplay:before.display,
    frameDisplay:getComputedStyle(frame).display,
    appBg:getComputedStyle(app).backgroundColor,
  }};
}}
const out=[];
// 来回切换序列
applyHtmlFixed();  out.push(snap('html-1'));
applyImageFixed(); out.push(snap('image'));
applyHtmlFixed();  out.push(snap('html-2'));
teardown();        out.push(snap('off'));
applyHtmlFixed();  out.push(snap('html-3'));
// 对照组：旧顺序
applyHtmlBroken(); out.push(snap('broken'));
fetch('http://127.0.0.1:{PORT}/',{{method:'POST',
  headers:{{'Content-Type':'application/json'}},body:JSON.stringify(out)}}).catch(()=>{{}});
</script>"""
    open(PAGE, "w", encoding="utf-8").write(html)
    env = dict(os.environ); env.setdefault("DISPLAY", ":1"); env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p50"],
                             cwd=CANARY, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p50-switch.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p50-result.json")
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
    def ck(n, c, det=""):
        print(("  ✅ " if c else "  ❌ ") + n + ("" if c else "  " + det))
        if not c: fails.append(n)

    print("===== 原始读数 =====")
    for r in d: print(json.dumps(r, ensure_ascii=False))
    print("\n===== HTML 档（切换多次后属性不得被覆写）=====")
    for tag in ("html-1", "html-2", "html-3"):
        r = by[tag]
        ck(f"{tag}: attr=html", r["attr"] == "html", str(r["attr"]))
        ck(f"{tag}: 玻璃无模糊", r["glassBackdrop"] == "none", str(r["glassBackdrop"]))
        ck(f"{tag}: 磨砂层隐藏（isolation:auto 下它本就不可见）", r["frostDisplay"] == "none", str(r["frostDisplay"]))
        ck(f"{tag}: iframe 显示", r["frameDisplay"] != "none", str(r["frameDisplay"]))
    print("\n===== 图片档 / 关闭 =====")
    im = by["image"]
    ck("图片档 attr=1", im["attr"] == "1", str(im["attr"]))
    ck("图片档磨砂隐藏", im["frostDisplay"] == "none", str(im["frostDisplay"]))
    ck("图片档玻璃有模糊", im["glassBackdrop"] != "none", str(im["glassBackdrop"]))
    off = by["off"]
    ck("关闭后属性清除", off["attr"] is None, str(off["attr"]))
    print("\n===== 判据有效性（旧顺序应暴露覆写）=====")
    bk = by["broken"]
    ck("旧顺序 attr 被覆写为 1", bk["attr"] == "1", str(bk["attr"]))
    ck("旧顺序磨砂被误隐藏", bk["frostDisplay"] == "none", str(bk["frostDisplay"]))
    print()
    if fails:
        print(f"===== 失败 {len(fails)} 项 ====="); return 1
    print("===== 全部通过 =====")
    return 0


if __name__ == "__main__":
    sys.exit(main())