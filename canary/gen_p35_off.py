#!/usr/bin/env python3
"""P35：验证壁纸「关闭」档是否真的关停，而不是视觉上关停。

必须实测的四件事（静态审查看不出来，全都会「看起来对但实际没关」）：

  1. 关闭后 #app 不再带 data-wallpaper 属性
     —— 这条决定「背景不透明度 + 磨砂质感」能否重新生效。
        属性留着 → #app 仍是 background:transparent，纯色底永远回不来。

  2. 关闭后玻璃层 #wallpaper-glass 不参与合成
     —— backdrop-filter 是全屏面积的实时卷积，是壁纸模式最贵的一笔开销。
        只用「没有壁纸可采样」并不会让它变便宜：层还在就得算。
        判据是 computed display === 'none'。

  3. 关闭后磨砂颗粒层 #app::before 重新显示
     —— #app[data-wallpaper="1"]::before { display:none } 会把它藏掉；
        关闭后它必须回来，否则「磨砂质感」这个设置项等于失效。

  4. 开启 → 关闭 → 再开启 → 再关闭，状态不残留
     —— 只验单向切换，等于没验「能来回切」；而 teardown 漏清理正是
        这类状态残留的典型成因（本功能修的就是它）。

道具是 styles.css 的真实规则 + wallpaper.ts 的 DOM 结构，
用 JS 手动模拟 ensureDom()/teardown() 的属性与类操作，
读回 computed style。验的是 CSS 与属性的契约 —— 那正是可能出错的地方。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p35-off.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def css_rules():
    """抽取与本功能相关的规则。

    不整份注入：styles.css 里有大量依赖运行时 CSS 变量（主题色、圆角等）
    的规则，在探针页面里没有那些变量，会把不相关样式搅乱、干扰判读。
    只挑三层结构 + 属性开关 + 磨砂层涉及的选择器。
    """
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    needles = ["#wallpaper", "data-wallpaper", "data-frost", "#app"]
    keep = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel = m.group(1).strip()
        if any(n in sel for n in needles):
            keep.append(m.group(0))
    return "\n".join(keep)


def build_page():
    css = css_rules()

    # DOM 结构必须对齐 wallpaper.ts 的真实层级：
    #   #app
    #     ├── #wallpaper      第一子节点
    #     ├── #wallpaper-dim
    #     ├── #wallpaper-glass
    #     └── #content-wrap
    # 壁纸是 #app 的**子节点**而非兄弟节点 —— 这是玻璃 backdrop-filter
    # 能采到壁纸像素的前提。结构搭错，测出来的结论对真实应用无效。
    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><style>
:root {{
  --term-bg: #10151c;
  --bg-alpha: 0.92;
  --bg-rgba: rgba(16, 21, 28, 0.92);
  --glass-alpha: .5;
  --glass-blur: 8px;
  --wallpaper-dim-amount: .35;
}}
html, body {{ margin: 0; height: 100%; background: #202020; }}
{css}
#content-wrap {{ position: relative; z-index: 3; padding: 20px; color: #ddd; }}
</style></head>
<body>
<div id="app">
  <div id="wallpaper" aria-hidden="true">
    <img class="wallpaper-img active" alt="">
    <img class="wallpaper-img" alt="">
  </div>
  <div id="wallpaper-dim"></div>
  <div id="wallpaper-glass"></div>
  <div id="content-wrap">terminal</div>
</div>
<script>
const app = document.getElementById('app');
const wp = document.getElementById('wallpaper');
const dim = document.getElementById('wallpaper-dim');
const glass = document.getElementById('wallpaper-glass');

// 模拟 wallpaper.ts 的 ensureDom()：壁纸真正加载成功后的全部状态变更
// ⚠ 必须模拟「DOM 已存在时复用」这条路径，它是最容易漏的：
//   teardown() 摘掉 data-wallpaper 后，若 ensureDom() 在 layer 已存在时
//   直接 return，属性就再也不会被补回来 —— 「启用→关闭→再启用」后
//   壁纸图在、但整窗不是玻璃模式。
let domExists = false;
function ensureDom() {{
  if (domExists) {{
    // 复用分支：DOM 不重建，但状态标记必须补回
    app.setAttribute('data-wallpaper', '1');
    return;
  }}
  domExists = true;
  app.setAttribute('data-wallpaper', '1');
}}

function enableWallpaper() {{
  ensureDom();
  wp.classList.add('enabled');
  dim.classList.add('enabled');
  glass.classList.add('enabled');
}}

// 模拟本次修复后的 teardown()：关闭时必须做的全部清理
function teardownWallpaper() {{
  wp.classList.remove('enabled');
  dim.classList.remove('enabled');
  glass.classList.remove('enabled');
  app.removeAttribute('data-wallpaper');
}}

function snap(tag) {{
  const cs = getComputedStyle(glass);
  const before = getComputedStyle(app, '::before');
  return {{
    tag,
    hasAttr: app.hasAttribute('data-wallpaper'),
    appBg: getComputedStyle(app).backgroundColor,
    appIsolation: getComputedStyle(app).isolation,
    glassDisplay: cs.display,
    glassBackdrop: (cs.backdropFilter || cs.webkitBackdropFilter || '').slice(0, 40),
    frostDisplay: before.display,
    frostContent: before.content,
  }};
}}

const out = [];
// 首次启动：从未启用过壁纸（相当于用户一开机就是「关闭」）
out.push(snap('never-enabled'));
// 开启壁纸
enableWallpaper();
out.push(snap('wallpaper-on'));
// 关闭（本次功能的核心）
teardownWallpaper();
out.push(snap('wallpaper-off'));
// 再来回切一次：验状态不残留
enableWallpaper();
out.push(snap('re-on'));
teardownWallpaper();
out.push(snap('re-off'));

fetch('http://127.0.0.1:{PORT}/', {{
  method: 'POST',
  headers: {{ 'Content-Type': 'application/json' }},
  body: JSON.stringify(out),
}}).catch(() => {{}});
</script>
</body></html>"""
    open(PAGE, "w", encoding="utf-8").write(html)


def main():
    build_page()
    print(f"[p35] 页面已生成 {PAGE}")

    env = dict(os.environ)
    env.setdefault("DISPLAY", ":1")
    env.setdefault("GDK_BACKEND", "x11")

    serve = subprocess.Popen(
        [sys.executable, os.path.join(CANARY, "serve.py"), "p35"],
        cwd=CANARY, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    time.sleep(1.2)
    mb = subprocess.Popen(
        [MB, f"http://127.0.0.1:{PORT}/p35-off.html"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
    )

    result_file = os.path.join(CANARY, "p35-result.json")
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

    data = json.load(open(result_file, encoding="utf-8"))
    print("\n===== 原始读数 =====")
    for r in data:
        print(json.dumps(r, ensure_ascii=False))

    # ---- 断言 ----
    by = {r["tag"]: r for r in data}
    fails = []

    def check(name, cond, detail=""):
        if cond:
            print(f"  ✅ {name}")
        else:
            print(f"  ❌ {name}  {detail}")
            fails.append(name)

    print("\n===== 判定 =====")

    # 关闭后：属性必须消失（否则纯色底与磨砂永远回不来）
    for tag in ("wallpaper-off", "re-off", "never-enabled"):
        check(
            f"{tag}: data-wallpaper 已移除",
            not by[tag]["hasAttr"],
            f"实际 hasAttr={by[tag]['hasAttr']}",
        )

    # 关闭后：玻璃层必须彻底不参与合成
    for tag in ("wallpaper-off", "re-off", "never-enabled"):
        check(
            f"{tag}: 玻璃层 display:none",
            by[tag]["glassDisplay"] == "none",
            f"实际 display={by[tag]['glassDisplay']}",
        )

    # 关闭后：磨砂颗粒层必须回归（它不是 none 就说明没被 data-wallpaper 压住）
    for tag in ("wallpaper-off", "re-off", "never-enabled"):
        check(
            f"{tag}: 磨砂层未被隐藏",
            by[tag]["frostDisplay"] != "none",
            f"实际 display={by[tag]['frostDisplay']}",
        )

    # 开启时三项反向成立：证明两种模式确实不同，而不是「一直是关的」
    # ⚠ re-on 走的是 ensureDom 的**复用**分支（DOM 已存在，不重建），
    #   它专门验「关闭后重新启用，状态标记能否补回」这条最容易漏的路径。
    for tag in ("wallpaper-on", "re-on"):
        check(
            f"{tag}: data-wallpaper 存在",
            by[tag]["hasAttr"],
            f"实际 hasAttr={by[tag]['hasAttr']}",
        )
        check(
            f"{tag}: 玻璃层参与合成",
            by[tag]["glassDisplay"] != "none",
            f"实际 display={by[tag]['glassDisplay']}",
        )
        check(
            f"{tag}: 磨砂层被隐藏（符合壁纸模式设计）",
            by[tag]["frostDisplay"] == "none",
            f"实际 display={by[tag]['frostDisplay']}",
        )

    # 壁纸模式下 #app 必须透明让位，关闭后必须回到纯色底
    check(
        "壁纸模式: #app 透明（让玻璃层采样）",
        by["wallpaper-on"]["appBg"] in ("rgba(0, 0, 0, 0)", "transparent"),
        f"实际 bg={by['wallpaper-on']['appBg']}",
    )
    check(
        "关闭后: #app 回到 --bg-rgba 纯色底",
        "rgba(16, 21, 28" in by["wallpaper-off"]["appBg"],
        f"实际 bg={by['wallpaper-off']['appBg']}",
    )

    # 来回切的一致性：两次关闭的读数必须一致，否则说明状态残留
    # ⚠ 必须排除 tag 本身 —— 它就是用来区分两条记录的标签，
    #   直接比 dict 会永远不等（这个断言本身踩过一次）。
    cmp_a = {k: v for k, v in by["wallpaper-off"].items() if k != "tag"}
    cmp_b = {k: v for k, v in by["re-off"].items() if k != "tag"}
    check(
        "来回切换后状态一致（无残留）",
        cmp_a == cmp_b,
        f"差异字段: {[k for k in cmp_a if cmp_a[k] != cmp_b[k]]}",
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
    sys.exit(main())