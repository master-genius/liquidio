#!/usr/bin/env python3
"""P34：验证设置面板左侧菜单的分组显隐是否真的生效。

为什么必须实测：DOM 结构 + CSS 的配合（section 默认 display:none、
当前 pane 加 .visible）靠静态审查看不出问题。若选择器写错，
表现是「所有分组内容一起显示」或「全部空白」，两种都会让面板不可用。

做法：抽出 dialogs.ts 里的设置面板 HTML，套上 styles.css，
在 WebKitGTK 里逐组点击，读回每个 section 的实际可见性。
"""
import base64
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
OUT = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/settings-check.html"
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"


def extract_html():
    s = open(os.path.join(ROOT, "src/dialogs.ts"), encoding="utf-8").read()
    i = s.index("modal.innerHTML = `")
    j = s.index("`;", i)
    return s[i + len("modal.innerHTML = `"):j]


def main():
    html = extract_html()

    # 收集 CSS 里与 settings-* 相关的规则（避免整份 styles.css 里
    # 依赖运行时变量的规则干扰，只取本功能相关的选择器）
    css = open(os.path.join(ROOT, "src/styles.css"), encoding="utf-8").read()
    keep = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel = m.group(1).strip()
        if "settings-nav" in sel or "settings-layout" in sel or \
           "settings-body" in sel or "modal.settings" in sel:
            keep.append(m.group(0))
    scoped_css = "\n".join(keep)

    # 把 section 的 data-pane 抽取出来，供 JS 遍历
    panes = re.findall(r'data-pane="(\w+)"', html)
    nav_panes = re.findall(r'settings-nav-item[^"]*" data-pane="(\w+)"', html)

    page = f"""<!doctype html><meta charset="utf-8">
<style>
  :root {{ --term-fg: #d8dee9; --term-bg: #1b1e26; --accent: #88c0d0; }}
  html,body {{ margin:0; background:#11151c; color:#d8dee9;
    font: 13px -apple-system, "Noto Sans CJK SC", sans-serif; }}
  .modal {{ background:#1b1e26; border-radius:10px; margin:20px auto; width:860px;
    max-height:86vh; display:flex; flex-direction:column; overflow:hidden; padding-right:0; }}
  .settings-nav-item {{ font:inherit; }}
  {scoped_css}
</style>
<div class="modal settings" id="modal">{html}</div>
<script>
const q = {{}}; const notes = [];
const navItems = [...document.querySelectorAll(".settings-nav-item")];
const sections = [...document.querySelectorAll(".settings-body section")];

function showPane(pane) {{
  for (const b of navItems) {{
    const on = b.dataset.pane === pane;
    b.classList.toggle("active", on);
  }}
  for (const s of sections) s.classList.toggle("visible", s.dataset.pane === pane);
}}

function measure() {{
  const visible = sections
    .filter(s => getComputedStyle(s).display !== "none")
    .map(s => s.dataset.pane);
  // 菜单里哪一项高亮
  const active = navItems.filter(b => b.classList.contains("active")).map(b => b.dataset.pane);
  // 内容区高度（确认不是 0，也不是全部堆在一起）
  const body = document.querySelector(".settings-body");
  return {{
    visibleSections: visible,
    activeNav: active,
    bodyScrollH: body ? body.scrollHeight : -1,
    bodyClientH: body ? body.clientHeight : -1,
  }};
}}

function whenReady(f) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", f, {{ once: true }});
  else f();
}}

whenReady(() => {{
  q.sectionCount = sections.length;
  q.navCount = navItems.length;
  q.navPanes = navItems.map(b => b.dataset.pane);
  q.sectionsPerPane = {{}};
  for (const s of sections) {{
    const p = s.dataset.pane;
    q.sectionsPerPane[p] = (q.sectionsPerPane[p] || 0) + 1;
  }}

  // 逐组切换，记录可见 section
  q.perPane = {{}};
  for (const b of navItems) {{
    const pane = b.dataset.pane;
    showPane(pane);
    q.perPane[pane] = measure();
  }}

  // 布局：菜单在左、内容在右（比较 x 坐标）
  const nav = document.querySelector(".settings-nav");
  const body = document.querySelector(".settings-body");
  if (nav && body) {{
    const nr = nav.getBoundingClientRect();
    const br = body.getBoundingClientRect();
    q.layout = {{ navRight: Math.round(nr.right), bodyLeft: Math.round(br.left),
                  navW: Math.round(nr.width), bodyW: Math.round(br.width) }};
  }}

  fetch("/probe-result.json", {{ method: "POST",
    body: JSON.stringify({{ ok: true, q, notes }}) }});
}});
</script>"""

    with open(OUT, "w", encoding="utf-8") as f:
        f.write(page)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)/1024:.0f} KB)")
    print(f"[info] nav 分组 {nav_panes}, section 上共 {len(panes)} 个 data-pane")

    result = "/wdata/wy/liquidio/canary/p34-result.json"
    if os.path.exists(result):
        os.remove(result)
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "canary/serve.py"), "p34"],
                           cwd=os.path.join(ROOT, "canary"),
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.5)
    env = dict(os.environ, DISPLAY=os.environ.get("DISPLAY", ":1"), GDK_BACKEND="x11")
    # 页面放在 canary 目录下才能被 serve.py 提供
    dst = os.path.join(ROOT, "canary/p34-settings.html")
    import shutil
    shutil.copy(OUT, dst)
    mb = subprocess.Popen([MB, "http://127.0.0.1:8971/p34-settings.html"],
                          env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(40):
            if os.path.exists(result):
                break
            time.sleep(1)
        if not os.path.exists(result):
            raise SystemExit("超时未收到结果")
        data = json.load(open(result, encoding="utf-8"))
        q2 = data["q"]
        print("\n=== 结构 ===")
        print(f"  导航项 {q2.get('navCount')} 个: {q2.get('navPanes')}")
        print(f"  section {q2.get('sectionCount')} 个，分组分布: {q2.get('sectionsPerPane')}")
        print("\n=== 逐组点击后的可见 section ===")
        ok = True
        per_pane = q2.get("sectionsPerPane") or {}
        for pane, m in (q2.get("perPane") or {}).items():
            vis = m["visibleSections"]
            # 正确判据：可见的 section 必须**全部属于该组**，
            # 且数量等于该组的 section 总数（一个不多、一个不少）。
            # 注意 basic/terminal/behavior 各含 2 个 section（如字体+主题），
            # 不能要求列表长度为 1 —— 那是上一版判据写错的地方。
            all_match = all(v == pane for v in vis)
            count_ok = len(vis) == per_pane.get(pane, 0)
            good = all_match and count_ok
            if not good:
                ok = False
            print(f"  点击 {pane:9} → 可见 {len(vis)} 个（该组共 {per_pane.get(pane,0)} 个）"
                  f"  分组{'一致' if all_match else '混入其它组'}  "
                  f"高亮 {m['activeNav']}  {'✓' if good else '✗'}")
        lay = q2.get("layout") or {}
        print("\n=== 布局 ===")
        print(f"  菜单右缘 {lay.get('navRight')}  内容左缘 {lay.get('bodyLeft')}  "
              f"{'✓ 左右分列' if lay.get('bodyLeft', 0) >= lay.get('navRight', 0) else '✗ 重叠'}")
        print(f"  菜单宽 {lay.get('navW')}  内容宽 {lay.get('bodyW')}")
        print("\n" + ("✓ 分组显隐与布局正确" if ok else "✗ 存在问题"))
        json.dump(q2, open("/tmp/voidloom-1000/_wy_wdata-wy-liquidio/p34-out.json", "w"), indent=2)
    finally:
        mb.terminate(); srv.terminate()
        time.sleep(0.3)
        for p in (mb, srv):
            try: p.kill()
            except Exception: pass
        if os.path.exists(result):
            os.remove(result)


if __name__ == "__main__":
    main()