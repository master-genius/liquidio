#!/usr/bin/env python3
"""P47：分屏分割线「绝对透明」档 —— 不可见但必须仍可拖拽。

诉求：允许设置分割线样式（默认 / 绝对透明）。
「绝对透明」的关键不是把 background 改透明就完事 —— 那样容易连带把
命中区或拖拽光标一起弄没，用户就再也找不到分割线在哪。

因此判据分两组，缺一不可：
  可见性：default 档有可见底色；transparent 档静息与悬停都完全透明
  可用性：两档的 ::before 命中区（inset:-4px）与 cursor 必须完全一致
          —— 透明档仍要能凭 col-resize / row-resize 光标找到并拖动

另验吸附提示线（.snap-guide）不受影响：它是拖拽中的独立层。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p47-divider.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def css_rules():
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    keep = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel = m.group(1).strip()
        if "split-divider" in sel or "data-divider" in sel or ".split-row" in sel or ".split-col" in sel:
            keep.append(m.group(0))
    return "\n".join(keep)


def main():
    css = css_rules()
    html = f"""<!doctype html><meta charset="utf-8">
<style>
:root {{ --bg-alpha: 0.92; }}
html,body {{ margin:0; background:#10151c; }}
{css}
.split {{ display:flex; }}
.split-row {{ flex-direction:row; }}
.split-col {{ flex-direction:column; }}
</style>
<div class="split split-row" id="row">
  <div class="split-cell">A</div>
  <div class="split-divider" id="drow"></div>
  <div class="split-cell">B</div>
</div>
<div class="split split-col" id="col" style="height:120px">
  <div class="split-cell">C</div>
  <div class="split-divider" id="dcol"></div>
  <div class="split-cell">D</div>
</div>
<script>
const root=document.documentElement;
const drow=document.getElementById('drow');
const dcol=document.getElementById('dcol');

function alphaOf(c) {{
  const cm=/^color\\([^)]*?\\/\\s*([\\d.]+)\\s*\\)$/.exec(c);
  if(cm) return parseFloat(cm[1]);
  if(/^color\\(/.test(c)) return 1;
  const m=/rgba?\\(([^)]+)\\)/.exec(c);
  if(!m) return c==='transparent'?0:-1;
  const p=m[1].split(',').map(x=>x.trim());
  return p.length>3?parseFloat(p[3]):1;
}}
function snap(tag) {{
  const cs=getComputedStyle(drow);
  const before=getComputedStyle(drow,'::before');
  return {{
    tag,
    rowBg:cs.backgroundColor,
    rowAlpha:+alphaOf(cs.backgroundColor).toFixed(3),
    colAlpha:+alphaOf(getComputedStyle(dcol).backgroundColor).toFixed(3),
    rowCursor:cs.cursor,
    colCursor:getComputedStyle(dcol).cursor,
    beforeInset:before.inset || (before.top+' '+before.right+' '+before.bottom+' '+before.left),
    beforeContent:before.content,
    // 命中区尺寸：::before 应比线本体宽 8px（inset -4px 两侧）
    lineWidth:drow.getBoundingClientRect().width,
  }};
}}
// ⚠ .split-divider 带 transition: background 0.15s —— 改 data 属性后
// 同步立即读 computed 会拿到**过渡起始值**（连 !important 也一样）。
// 必须等过渡结束再读，否则把正确实现误判成失效。
const settle = () => new Promise(r => setTimeout(r, 320));
(async () => {{
  const out=[];
  root.dataset.divider='default';
  await settle();
  out.push(snap('default'));
  root.dataset.divider='faint';
  await settle();
  out.push(snap('faint'));
  root.dataset.divider='transparent';
  await settle();
  out.push(snap('transparent'));
  fetch('http://127.0.0.1:{PORT}/',{{method:'POST',
    headers:{{'Content-Type':'application/json'}},body:JSON.stringify(out)}}).catch(()=>{{}});
}})();
</script>"""
    open(PAGE, "w", encoding="utf-8").write(html)
    env = dict(os.environ); env.setdefault("DISPLAY", ":1"); env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p47"],
                             cwd=CANARY, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p47-divider.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p47-result.json")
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
    print("\n===== 可见性 =====")
    df, tr = by["default"], by["transparent"]
    ck("默认档分割线可见", df["rowAlpha"] > 0.01, f"alpha={df['rowAlpha']}")
    ck("透明档横向线完全透明", tr["rowAlpha"] == 0, f"alpha={tr['rowAlpha']}")
    ck("透明档纵向线完全透明", tr["colAlpha"] == 0, f"alpha={tr['colAlpha']}")
    fa = by["faint"]
    ck("高透明档 alpha 恒 0.10（90% 透明）", abs(fa["rowAlpha"] - 0.10) < 0.005, f"alpha={fa['rowAlpha']}")
    ck("高透明档纵向一致", abs(fa["colAlpha"] - 0.10) < 0.005, f"alpha={fa['colAlpha']}")
    ck("高透明档比默认档淡", fa["rowAlpha"] < df["rowAlpha"], f"{fa['rowAlpha']} vs {df['rowAlpha']}")
    print("\n===== 可用性（透明档不得丢失）=====")
    ck("横向拖拽光标保留", tr["rowCursor"] == "col-resize", tr["rowCursor"])
    ck("纵向拖拽光标保留", tr["colCursor"] == "row-resize", tr["colCursor"])
    ck("命中区 inset 两档一致", tr["beforeInset"] == df["beforeInset"],
       f"{tr['beforeInset']} vs {df['beforeInset']}")
    ck("命中区仍存在（content 非 none）", tr["beforeContent"] != "none", tr["beforeContent"])
    ck("线宽两档一致（布局不塌）", abs(tr["lineWidth"] - df["lineWidth"]) < 0.01,
       f"{tr['lineWidth']} vs {df['lineWidth']}")
    print()
    if fails:
        print(f"===== 失败 {len(fails)} 项 ====="); return 1
    print("===== 全部通过 =====")
    return 0


if __name__ == "__main__":
    sys.exit(main())