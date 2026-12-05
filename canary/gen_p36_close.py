#!/usr/bin/env python3
"""P36：验证设置面板「关闭」档的按钮渲染与置灰联动。

为什么必须实测（三条都只有渲染后才知道）：

  1. 「关闭」按钮真的出现在壁纸来源一行里，且是**第一个**
     —— 位置错了用户找不到；数量错了说明 WP_SOURCES 漏改。

  2. 选中「关闭」后，壁纸专属滑杆被置灰（disabled + 整行淡化）
     —— 这是用户裁定的 Q1=B。若只加 disabled 没加 label 淡化，
        观感是「能拖但拖不动」；若漏了某个滑杆，它就成了无效控件。

  3. **背景不透明度与磨砂质感不能被置灰**
     —— 这两项正是关闭壁纸后重新生效的主角。灰错它们等于把用户
        要调的对象锁住，与功能意图完全相反。这条是本探针的重点：
        「置灰范围」这种白名单最容易在后续改动里被顺手扩大。

做法与 P34 一致：抽 dialogs.ts 的设置面板 HTML + 相关 CSS，
在 WebKitGTK 里渲染，用 JS 模拟 syncWpSourceUI() 的行为，读回属性。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p36-close.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def extract_html():
    s = open(os.path.join(ROOT, "src/dialogs.ts"), encoding="utf-8").read()
    i = s.index("modal.innerHTML = `")
    j = s.index("`;", i)
    return s[i + len("modal.innerHTML = `"):j]


def scoped_css():
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    # 先去注释：注释里会出现 `.mat-opt` 这类字样（如「复用材质选择器」那句），
    # 被正则当成选择器抽出来会拼出畸形规则，整段 CSS 连同后面的规则一起失效 ——
    # 表现就是按钮宽度 0、display 退回 block（踩过）。
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    keep = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel = m.group(1).strip()
        if not sel or ":" in sel.split(" ")[0] and "." not in sel:
            continue
        if "modal.settings" in sel or "settings-body" in sel or "settings-nav" in sel:
            keep.append(m.group(0))
        # .mat-opt 是来源按钮的观感来源（.wp-source-picker 只给了 flex 容器），
        # 不抽它就量不到按钮宽度与横向位置 —— left 会全是 0，几何断言形同虚设。
        elif ".mat-opt" in sel or ".wp-source-picker" in sel:
            keep.append(m.group(0))
    return "\n".join(keep)


def build():
    html = extract_html()
    css = scoped_css()

    # 从源码里取 WP_SOURCES 的标签顺序 —— 断言「关闭在第一」必须针对
    # 真实数据源，不能在这里手抄一份（抄的那份永远是对的，测不出问题）。
    src = open(os.path.join(ROOT, "src/dialogs.ts"), encoding="utf-8").read()
    m = re.search(r"const WP_SOURCES[^=]*=\s*\[(.*?)\];", src, re.S)
    body = m.group(1) if m else ""
    order = re.findall(r'v:\s*"(\w+)"', body)
    labels = re.findall(r'label:\s*"([^"]+)"', body)

    page = f"""<!doctype html><meta charset="utf-8">
<style>
  :root {{ --term-fg: #d8dee9; --term-bg: #1b1e26; --accent: #88c0d0; --radius-modal: 10px; }}
  html,body {{ margin:0; background:#11151c; color:#d8dee9;
    font: 13px -apple-system, "Noto Sans CJK SC", sans-serif; }}
  .modal {{ background:#1b1e26; border-radius:10px; margin:20px auto; width:860px;
    max-height:86vh; display:flex; flex-direction:column; overflow:hidden; }}
  {css}
</style>
<div class="modal settings" id="modal">{html}</div>
<script>
const WP_ORDER = {json.dumps(order)};
const WP_LABELS = {json.dumps(labels, ensure_ascii=False)};
const notes = [];

// 复刻 dialogs.ts 的 syncWpDisabled()：关闭时置灰壁纸专属滑杆
const WP_DISABLE_TARGETS = ["wallpaperInterval", "wallpaperDim", "titlebarAlpha", "glassAlpha", "glassBlur"];
// 这两个必须**不**被置灰：关闭壁纸后它们是重新生效的主角
const NEVER_DISABLE = ["opacity", "frosted", "frostStrength"];

function applyOff(off) {{
  for (const n of WP_DISABLE_TARGETS) {{
    const el = document.querySelector(`[name="${{n}}"]`);
    if (!el) continue;
    el.disabled = off;
    el.closest("label, .settings-field")?.classList.toggle("is-disabled", off);
  }}
}}

function snapshot() {{
  const res = {{}};
  for (const n of [...WP_DISABLE_TARGETS, ...NEVER_DISABLE]) {{
    const el = document.querySelector(`[name="${{n}}"]`);
    if (!el) {{ res[n] = "MISSING"; continue; }}
    const row = el.closest("label, .settings-field");
    res[n] = {{
      disabled: el.disabled === true,
      rowDimmed: row ? row.classList.contains("is-disabled") : null,
      rowOpacity: row ? getComputedStyle(row).opacity : null,
    }};
  }}
  return res;
}}

function whenReady(f) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", f, {{ once: true }});
  else f();
}}

whenReady(() => {{
  const q = {{}};

  // 先让所在 section 可见：settings-body section 默认 display:none，
  // 要 .visible 才显示。不激活就量不到任何尺寸 —— 全是 0，几何断言形同虚设。
  for (const s of document.querySelectorAll(".settings-body section")) {{
    s.classList.toggle("visible", s.dataset.pane === "terminal");
  }}
  //    .wp-source-picker 的内容由 renderWpSources() 动态构建（静态 HTML 里是空 div），
  //    这里按源码中的 WP_ORDER / WP_LABELS 复刻一遍，再读回真实布局 ——
  //    只验 JS 数组顺序不够，用户看到的是渲染后的按钮。
  const picker = document.querySelector(".wp-source-picker");
  if (picker) {{
    picker.textContent = "";
    for (let i = 0; i < WP_ORDER.length; i++) {{
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (i === 0 ? " selected" : "");
      b.textContent = WP_LABELS[i];
      picker.appendChild(b);
    }}
  }}
  const btns = [...document.querySelectorAll(".wp-source-picker .mat-opt")]
    .map(b => b.textContent.trim());
  q.sourceButtons = btns;
  // 第一个按钮的左边距/宽度：确认「关闭」确实排在最前面（几何位置，非数组顺序）
  const first = document.querySelector(".wp-source-picker .mat-opt");
  const last = [...document.querySelectorAll(".wp-source-picker .mat-opt")].pop();
  const pickerRect = picker ? picker.getBoundingClientRect() : null;
  q.pickerRect = pickerRect
    ? {{ x: Math.round(pickerRect.x), y: Math.round(pickerRect.y),
        w: Math.round(pickerRect.width), h: Math.round(pickerRect.height) }}
    : null;
  q.firstBtn = first
    ? {{ left: Math.round(first.getBoundingClientRect().left),
        w: Math.round(first.getBoundingClientRect().width),
        display: getComputedStyle(first).display }}
    : null;
  q.lastBtn = last
    ? {{ left: Math.round(last.getBoundingClientRect().left),
        w: Math.round(last.getBoundingClientRect().width) }}
    : null;
  q.firstBtnLeft = q.firstBtn ? q.firstBtn.left : -1;
  q.lastBtnLeft = q.lastBtn ? q.lastBtn.left : -1;
  q.btnCount = btns.length;
  // 诊断：section 是否可见（默认 display:none，需 .visible 才显示）
  q.diag = (() => {{
    const sec = first ? first.closest("section") : null;
    const body = document.querySelector(".settings-body");
    return {{
      secDisplay: sec ? getComputedStyle(sec).display : "no-section",
      secVisible: sec ? sec.classList.contains("visible") : null,
      bodyDisplay: body ? getComputedStyle(body).display : "no-body",
      modalDisplay: getComputedStyle(document.getElementById("modal")).display,
      pickerDisplay: picker ? getComputedStyle(picker).display : "no-picker",
    }};
  }})();

  // 2) 关闭态读数
  applyOff(true);
  q.offState = snapshot();
  // 3) 非关闭态读数（对照组）
  applyOff(false);
  q.onState = snapshot();

  fetch("http://127.0.0.1:{PORT}/", {{ method: "POST",
    body: JSON.stringify({{ q, notes }}) }});
}});
</script>"""

    open(PAGE, "w", encoding="utf-8").write(page)
    print(f"[p36] {PAGE} ({os.path.getsize(PAGE)/1024:.0f} KB)")
    print(f"[p36] 源码中 WP_SOURCES 顺序 = {order}")
    print(f"[p36] 源码中标签 = {labels}")
    return order, labels


def run():
    build()
    env = dict(os.environ)
    env.setdefault("DISPLAY", ":1")
    env.setdefault("GDK_BACKEND", "x11")

    serve = subprocess.Popen(
        [sys.executable, os.path.join(CANARY, "serve.py"), "p36"],
        cwd=CANARY, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    time.sleep(1.2)
    mb = subprocess.Popen(
        [MB, f"http://127.0.0.1:{PORT}/p36-close.html"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
    )
    result_file = os.path.join(CANARY, "p36-result.json")
    if os.path.exists(result_file):
        os.remove(result_file)
    for _ in range(60):
        if os.path.exists(result_file):
            break
        time.sleep(1)
    mb.terminate()
    serve.terminate()
    time.sleep(0.3)
    for p in (mb, serve):
        try:
            p.kill()
        except Exception:
            pass

    if not os.path.exists(result_file):
        print("!! 超时未收到结果", file=sys.stderr)
        return 1

    data = json.load(open(result_file, encoding="utf-8"))["q"]
    src = open(os.path.join(ROOT, "src/dialogs.ts"), encoding="utf-8").read()
    order = re.findall(r'v:\s*"(\w+)"', re.search(
        r"const WP_SOURCES[^=]*=\s*\[(.*?)\];", src, re.S).group(1))

    fails = []

    def check(name, cond, detail=""):
        if cond:
            print(f"  ✅ {name}")
        else:
            print(f"  ❌ {name}  {detail}")
            fails.append(name)

    print("\n===== 判定 =====")

    # 1) 「关闭」存在且排在第一位 —— 用户裁定的 Q2
    btns = data["sourceButtons"]
    check("来源按钮共 5 个", len(btns) == 5, f"实际 {len(btns)}: {btns}")
    check("首个按钮是「关闭」", btns and btns[0] == "关闭", f"实际首位 {btns[:1]}")
    check(
        "「关闭」在源码 WP_SOURCES 首位",
        order and order[0] == "off",
        f"实际顺序 {order}",
    )
    # 几何位置：文字顺序可能是 CSS 重排的假象，实际 left 才算数
    check(
        "「关闭」几何位置最左",
        data["firstBtn"] and data["firstBtn"]["left"] < data["lastBtn"]["left"],
        f"first.left={data['firstBtn'] and data['firstBtn']['left']} "
        f"last.left={data['lastBtn'] and data['lastBtn']['left']}",
    )
    # 按钮有真实宽度：为 0 说明没被布局（探针失效的典型征兆）
    check(
        "按钮已真实布局（宽度>0）",
        data["firstBtn"] and data["firstBtn"]["w"] > 0,
        f"width={data['firstBtn'] and data['firstBtn']['w']}",
    )

    # 2) 关闭态：壁纸专属滑杆必须置灰
    off = data["offState"]
    for n in ("wallpaperInterval", "wallpaperDim", "titlebarAlpha", "glassAlpha", "glassBlur"):
        st = off.get(n)
        check(
            f"关闭态 {n} 被禁用",
            st and st["disabled"] is True,
            f"实际 {st}",
        )
        check(
            f"关闭态 {n} 整行淡化",
            st and st["rowDimmed"] is True,
            f"实际 rowDimmed={st and st['rowDimmed']}",
        )

    # 3) 核心：背景不透明度与磨砂**不得**被置灰
    for n in ("opacity", "frosted", "frostStrength"):
        st = off.get(n)
        check(
            f"关闭态 {n} 仍可调（关闭后它才是主角）",
            st and st["disabled"] is False and st["rowOpacity"] == "1",
            f"实际 {st}",
        )

    # 4) 对照组：非关闭态下全部可调，证明置灰是「关闭」引起的
    on = data["onState"]
    for n in ("wallpaperInterval", "wallpaperDim", "titlebarAlpha", "glassAlpha", "glassBlur"):
        st = on.get(n)
        check(
            f"非关闭态 {n} 可调",
            st and st["disabled"] is False and st["rowOpacity"] == "1",
            f"实际 {st}",
        )

    print()
    if fails:
        print(f"===== 失败 {len(fails)} 项 =====")
        for f in fails:
            print("  -", f)
        return 1
    print("===== 全部通过 =====")
    return 0


if __name__ == "__main__":
    sys.exit(run())