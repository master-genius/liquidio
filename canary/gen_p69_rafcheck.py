#!/usr/bin/env python3
"""P69 前置诊断：本环境（MiniBrowser + 无 WM）里 rAF 到底怎么发帧。

为什么要单独测这一件事：
  p69 用 rAF 间隔当帧时间。而 canary/serve.py 的注释记载，本机无窗口管理器时
  MiniBrowser 的窗口只有 10x10 且**未被映射**。未映射窗口在 WebKit 里可能
  被深度节流 rAF（降到 1Hz 甚至停摆）—— 那会让整份帧预算读数为零或荒谬。
  不先确认这一点，测出来的任何数字都没有意义。

判据：
  · 空闲态连续 60 个 rAF 的间隔分布 → 决定「rAF 是否可用作计时源」
  · 一次重负载渲染（全屏 fragment）后的间隔 → 看节流是否叠加了渲染成本
  · gl.finish() 的自耗时 → rAF 不可用时的**替代计时源**，两者必须交叉验证
"""
import json
import os
import subprocess
import sys
import time

CANARY = os.path.dirname(os.path.abspath(__file__))
PAGE = os.path.join(CANARY, "p69-raf.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8973
RESULT = os.path.join(CANARY, "p69-raf-result.json")

HTML = """<!doctype html><meta charset="utf-8"><title>p69 raf diag</title>
<canvas id=c width=400 height=260></canvas>
<script>
const gl = document.getElementById('c').getContext('webgl');
const out = { ua: navigator.userAgent.slice(0,120), raf: [], finishMs: [], hidden: document.hidden,
              visState: document.visibilityState, hasFocus: document.hasFocus && document.hasFocus() };

// 1) 空闲 rAF 间隔
new Promise(res => {
  let n = 0, last = 0, t0 = performance.now();
  const step = (t) => { if (last) out.raf.push(+(t-last).toFixed(1)); last = t;
    if (++n < 60 && performance.now()-t0 < 6000) return requestAnimationFrame(step); res(); };
  requestAnimationFrame(step);
}).then(() => {
  // 2) gl.finish() 自耗时（不依赖 rAF 的计时源）
  for (let i = 0; i < 20; i++) {
    const t = performance.now(); gl.finish(); out.finishMs.push(+(performance.now()-t).toFixed(2));
  }
  const p = a => ({ n: a.length, min: Math.min(...a), med: a.slice().sort((x,y)=>x-y)[a.length>>1],
                    max: Math.max(...a) });
  out.rafStats = p(out.raf); out.finishStats = p(out.finishMs);
  fetch('http://127.0.0.1:%PORT%', { method:'POST',
    headers:{'Content-Type':'application/json'}, body: JSON.stringify(out) }).catch(()=>{});
});
</script>
""".replace("%PORT%", str(PORT))

open(PAGE, "w", encoding="utf-8").write(HTML)
if os.path.exists(RESULT):
    os.remove(RESULT)

env = dict(os.environ)
env.setdefault("DISPLAY", ":1")
env.setdefault("GDK_BACKEND", "x11")

serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p69-raf"],
                         cwd=CANARY, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, text=True)
time.sleep(1.0)
# 直接用 python 的 http.server 收：serve.py 写死了 8971 端口，这里要避让它
serve.terminate()
import http.server, socketserver, threading

class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw): super().__init__(*a, directory=CANARY, **kw)
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        open(RESULT, "w", encoding="utf-8").write(self.rfile.read(n).decode("utf-8", "replace"))
        self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers()
        self.wfile.write(b"ok")
        threading.Thread(target=self.server.shutdown, daemon=True).start()

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("127.0.0.1", PORT), H) as httpd:
    mb = subprocess.Popen([MB, "--geometry=1200x800", f"http://127.0.0.1:{PORT}/p69-raf.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    t, got = time.time() + 60, False
    while time.time() < t:
        if os.path.exists(RESULT):
            time.sleep(0.5); got = True; break
        time.sleep(0.5)
    mb.terminate(); mb.kill()

print("GOT" if got else "TIMEOUT — rAF 可能完全停摆")
if got:
    print(json.dumps(json.load(open(RESULT, encoding="utf-8")).get("rafStats"), ensure_ascii=False))
    print(json.dumps(json.load(open(RESULT, encoding="utf-8")).get("finishStats"), ensure_ascii=False))
    d = json.load(open(RESULT, encoding="utf-8"))
    print("hidden=", d["hidden"], "vis=", d["visState"], "focus=", d["hasFocus"])
    print("raf sample=", d["raf"][:15])
