#!/usr/bin/env python3
"""P43：内置 HTML 壁纸能否在 file:// 下真正跑起来。

改了什么：两个 HTML 的 importmap 从服务器绝对路径
    /the-milky-way/three/build/three.module.min.js
    /quantum/three/examples/jsm/
改为本地相对路径
    ./three/three.module.min.js
    ./three/addons/
并补齐缺失的 OrbitControls（r181，与 three.core.min.js 的 REVISION 一致）。

必须实测的风险点（静态审查一律看不出来）：

  Q1 file:// 下 ES module 能否加载？
     Chromium 系对 file:// 的 module 有 CORS 限制（Origin 'null'），
     WebKitGTK 的策略需实测。若被拒 → 必须走自定义协议或 http 服务。

  Q2 importmap 的相对路径解析基准是文档 URL，file:// 下是否正确？

  Q3 OrbitControls 的 `from 'three'` 能否被 importmap 解析？
     （它是 addon，裸模块名依赖 importmap，不是相对路径）

  Q4 WebGL 上下文能否创建、画面是否真的在动？
     判据：canvas 存在 + 连续两帧 readPixels 有差异。

  Q5 四个 HTML 各自的 window.onerror 是否干净？
     静默失败是这类问题最常见的形态 —— 页面白屏但无任何报错。

做法：MiniBrowser 直接开 file:// 页面，页面把自检结果 POST 回本地服务。
⚠ file:// 页面 fetch http://127.0.0.1 属跨域，需服务端给 CORS 头；
  serve.py 没有该头，故这里改用**页面内 document.title 编码结果**，
  再由外部读取窗口标题（xprop）取回 —— 绕开跨域，不改动既有 serve.py。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
HTML_DIR = os.path.join(ROOT, "html")
OUT = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/p43"

# 注入到每个 HTML 副本里的自检脚本：把结果写进 document.title
PROBE = """
<script>
(function(){
  const errs = [];
  window.addEventListener('error', e => errs.push(String(e.message||e.type)));
  window.addEventListener('unhandledrejection', e => errs.push('reject:'+String(e.reason)));
  const t0 = performance.now();
  let frames = 0;
  (function tick(){ frames++; if (performance.now()-t0 < 2500) requestAnimationFrame(tick); })();
  setTimeout(() => {
    const cvs = [...document.querySelectorAll('canvas')];
    let gl = null, glOk = false, changed = false;
    if (cvs.length) {
      const c = cvs[0];
      // 不要新建上下文（会干扰页面自己的）；只探测已有的
      gl = c.getContext('webgl2') || c.getContext('webgl');
      glOk = !!gl;
      if (gl) {
        try {
          const w = Math.min(8, c.width), h = Math.min(8, c.height);
          const a = new Uint8Array(w*h*4);
          gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,a);
          setTimeout(() => {
            const b = new Uint8Array(w*h*4);
            gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,b);
            for (let i=0;i<a.length;i++) if (a[i]!==b[i]) { changed=true; break; }
            report();
          }, 400);
          return;
        } catch(e) { errs.push('readPixels:'+e.message); }
      }
    }
    report();
    function report(){
      const r = {
        canvas: cvs.length,
        gl: glOk,
        anim: changed,
        frames: frames,
        three: typeof window.THREE !== 'undefined',
        errs: errs.slice(0,3),
      };
      document.title = 'P43RESULT' + JSON.stringify(r);
    }
  }, 2600);
})();
</script>
"""


def prepare(name):
    """把原 HTML 复制到临时目录（保持相对路径结构），并注入自检。"""
    src = os.path.join(HTML_DIR, name)
    s = open(src, encoding="utf-8").read()
    # 注入到 </body> 前；若无 body 则追加
    if "</body>" in s:
        s = s.replace("</body>", PROBE + "</body>", 1)
    else:
        s += PROBE
    dst_dir = os.path.join(OUT, "run")
    os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, name)
    open(dst, "w", encoding="utf-8").write(s)
    return dst


def link_assets():
    """让临时目录能看到 three/（符号链接，保持相对路径 ./three/ 有效）。"""
    run = os.path.join(OUT, "run")
    os.makedirs(run, exist_ok=True)   # 必须先有父目录，否则 symlink 报 ENOENT
    dst = os.path.join(run, "three")
    if not os.path.exists(dst):
        os.symlink(os.path.join(HTML_DIR, "three"), dst)


def read_title(env):
    """用 xprop 读 MiniBrowser 窗口标题（绕开 file:// 跨域）。"""
    try:
        r = subprocess.run(["xprop", "-root", "_NET_ACTIVE_WINDOW"],
                           capture_output=True, text=True, env=env, timeout=5)
        m = re.search(r"window id # (0x[0-9a-f]+)", r.stdout)
        if not m:
            return None
        wid = m.group(1)
        r2 = subprocess.run(["xprop", "-id", wid, "WM_NAME"],
                            capture_output=True, text=True, env=env, timeout=5)
        return r2.stdout
    except Exception:
        return None


def main():
    os.makedirs(OUT, exist_ok=True)
    link_assets()
    env = dict(os.environ)
    env.setdefault("DISPLAY", ":1")
    env.setdefault("GDK_BACKEND", "x11")

    names = sorted(f for f in os.listdir(HTML_DIR) if f.endswith(".html"))
    results = {}
    for name in names:
        page = prepare(name)
        url = "file://" + page
        mb = subprocess.Popen([MB, "--geometry=1000x700", url],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        title = None
        for _ in range(14):
            time.sleep(0.6)
            t = read_title(env)
            if t and "P43RESULT" in t:
                title = t
                break
        mb.terminate(); time.sleep(0.3)
        try: mb.kill()
        except Exception: pass

        if title:
            m = re.search(r"P43RESULT(\{.*?\})\s*\"", title, re.S)
            if m:
                try:
                    results[name] = json.loads(m.group(1))
                    continue
                except Exception:
                    pass
            results[name] = {"raw_title": title.strip()[:200]}
        else:
            results[name] = {"error": "未取到自检结果（页面可能未加载或标题读取失败）"}

    print(json.dumps(results, indent=2, ensure_ascii=False))
    json.dump(results, open(os.path.join(CANARY, "p43-result.json"), "w"),
              indent=2, ensure_ascii=False)

    print("\n===== 判定 =====")
    ok = True
    for name, r in results.items():
        if "error" in r or "raw_title" in r:
            print(f"  ❌ {name}: {r}")
            ok = False
            continue
        flags = []
        if r.get("canvas", 0) == 0: flags.append("无canvas")
        if not r.get("gl"): flags.append("无WebGL")
        if r.get("errs"): flags.append(f"报错{r['errs']}")
        if flags:
            print(f"  ❌ {name}: {'; '.join(flags)}")
            ok = False
        else:
            anim = "动画中" if r.get("anim") else "静止"
            print(f"  ✅ {name}: canvas={r['canvas']} WebGL=OK {anim} frames={r.get('frames')}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())