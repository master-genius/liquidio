#!/usr/bin/env python3
"""P46：HTML 页面选择器 —— 验证「同步纯函数」设计是否消除了两个缺陷。

设计要点（这才是根因修复，不是打补丁）：
    取数据（异步，一次）与渲染（同步，多次）分离。
    渲染函数形如 f(清单, 选中) → DOM，是纯函数：
      · 同步 ⇒ 不可能并发交错
      · 幂等 ⇒ 调用 N 次与 1 次结果相同
    因此不需要序号守卫、不需要 wpDialogClosed 判断、不需要防重入。

被验证的两个缺陷：
  ① 选项重复出现 —— 旧实现在 await 前后各改一次 DOM，并发即叠加。
  ② 拖透明度导致 HTML 背景消失 —— 旧实现把「回退首个」写回配置变量，
     而 commit 是全量提交，于是 wallpaperHtml 被凭空写入 → applyWallpaper
     签名变化 → teardown → iframe 摘 src。

判据：
  · 渲染 N 次后按钮数恒等于文件数（幂等）
  · 任意次渲染后配置变量不被改写（只有点击才写）
  · 点击后写入正确文件名
  · 高亮回退只影响观感
"""
import json
import os
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p46-htmlsel.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971

PAGE_HTML = """<!doctype html><meta charset="utf-8">
<style>
  .wp-html-picker{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
  .mat-opt{padding:4px 10px;border:1px solid #444;border-radius:6px;background:#222;color:#ddd;cursor:pointer}
  .mat-opt.selected{border-color:#8cf;background:#1b2b3a}
</style>
<div class="wp-html-picker" id="picker"></div>
<script>
const picker = document.getElementById('picker');
const FILES = ['a.html','b.html','c.html','d.html'];

// —— 被测实现：与 dialogs.ts 的 renderWpHtml 逐行对应 ——
let wpHtml = '';          // 配置变量
let wpHtmlFiles = [];     // 清单：只取一次
let lastCommitted = null;

function renderWpHtml() {
  picker.textContent = '';
  if (wpHtmlFiles.length === 0) {
    const p = document.createElement('p');
    p.className = 'section-desc';
    p.textContent = '内置 HTML 目录为空。';
    picker.appendChild(p);
    return;
  }
  const names = wpHtmlFiles;
  const shown = wpHtml && names.includes(wpHtml) ? wpHtml : names[0];
  for (const name of names) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mat-opt' + (name === shown ? ' selected' : '');
    b.title = name;
    b.textContent = name.replace(/\\.html$/i, '');
    b.addEventListener('click', () => {
      wpHtml = name;
      renderWpHtml();
      commit();
    });
    picker.appendChild(b);
  }
}
function commit() { lastCommitted = { wallpaperHtml: wpHtml }; }

const count = () => picker.querySelectorAll('.mat-opt').length;
const out = {};

// 1. 空清单
renderWpHtml();
out.emptyButtons = count();
out.emptyHint = picker.textContent.includes('为空');

// 2. 幂等：同一状态渲染 5 次
wpHtmlFiles = FILES.slice();
for (let i = 0; i < 5; i++) renderWpHtml();
out.afterFive = count();
out.expected = FILES.length;
out.texts = [...picker.querySelectorAll('.mat-opt')].map(b => b.textContent);

// 3. 配置变量不得被渲染改写（缺陷二的核心）
out.configAfterRender = wpHtml;

// 4. 拖透明度：模拟重渲染 + 全量 commit
renderWpHtml(); commit();
out.configAfterDragCommit = lastCommitted.wallpaperHtml;

// 5. 高亮回退：配置指向已删除的文件，高亮应落首个，但配置不变
wpHtml = 'gone.html';
renderWpHtml();
out.highlightWhenMissing = picker.querySelector('.mat-opt.selected')?.textContent;
out.configUnchanged = wpHtml;

// 6. 点击写入
wpHtml = '';
renderWpHtml();
picker.querySelectorAll('.mat-opt')[2].click();
out.afterClick = lastCommitted.wallpaperHtml;

// 7. 对照：旧实现（async + 写回配置）确实会重复
async function renderBroken(delay) {
  picker.textContent = '';
  const files = await new Promise(r => setTimeout(() => r(FILES), delay));
  const names = files;
  if (wpHtml && !names.includes(wpHtml)) wpHtml = names[0];
  if (!wpHtml) wpHtml = names[0];
  for (const name of names) {
    const b = document.createElement('button');
    b.className = 'mat-opt'; b.textContent = name.replace(/\\.html$/i,'');
    picker.appendChild(b);
  }
}
(async () => {
  wpHtml = '';
  // 先清空再让两次调用交错：第一个立即清空并 await，第二个也清空并 await，
  // 两者返回时各自 append 一遍 —— 这正是旧实现的重复成因
  const p1 = renderBroken(80);
  const p2 = renderBroken(20);
  await Promise.all([p1, p2]);
  out.brokenButtons = count();
  out.brokenConfig = wpHtml;

  fetch('http://127.0.0.1:8971/', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(out)}).catch(()=>{});
})();
</script>"""


def main():
    open(PAGE, "w", encoding="utf-8").write(PAGE_HTML)
    env = dict(os.environ); env.setdefault("DISPLAY", ":1"); env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p46"],
                             cwd=CANARY, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p46-htmlsel.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p46-result.json")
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
    print(json.dumps(d, indent=2, ensure_ascii=False))
    fails = []
    def ck(n, c, det=""):
        print(("  ✅ " if c else "  ❌ ") + n + ("" if c else "  " + det))
        if not c: fails.append(n)

    print("\n===== 幂等性（同步纯函数）=====")
    ck("空清单显示提示", d["emptyHint"] is True and d["emptyButtons"] == 0)
    ck("渲染 5 次按钮数不变", d["afterFive"] == d["expected"],
       f"实际 {d['afterFive']} vs {d['expected']}")
    ck("按钮文本正确无重复", d["texts"] == ["a","b","c","d"], str(d["texts"]))

    print("\n===== 缺陷二：配置不被渲染改写 =====")
    ck("渲染后配置仍为空", d["configAfterRender"] == "", repr(d["configAfterRender"]))
    ck("拖透明度 commit 后仍为空", d["configAfterDragCommit"] == "",
       repr(d["configAfterDragCommit"]))
    ck("缺失文件时高亮回退首个", d["highlightWhenMissing"] == "a", str(d["highlightWhenMissing"]))
    ck("但配置本身不被改写", d["configUnchanged"] == "gone.html", repr(d["configUnchanged"]))
    ck("点击后正确写入", d["afterClick"] == "c.html", repr(d["afterClick"]))

    print("\n===== 判据有效性（旧实现应暴露缺陷）=====")
    ck("旧实现确实重复插入", d["brokenButtons"] > d["expected"], f"{d['brokenButtons']} 个")
    ck("旧实现确实改写配置", d["brokenConfig"] == "a.html", repr(d["brokenConfig"]))

    print()
    if fails:
        print(f"===== 失败 {len(fails)} 项 ====="); return 1
    print("===== 全部通过 =====")
    return 0


if __name__ == "__main__":
    sys.exit(main())