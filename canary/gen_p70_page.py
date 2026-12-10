#!/usr/bin/env python3
"""P70：验收 html/lit-mountain.html —— 三维壁纸页能否真的跑起来。

只做语法检查是不够的：着色器编译失败、几何为空、相机朝向错误、
贴图全黑，这些在 `node --check` 下全部"通过"，在屏幕上却是一片黑。
本探针在真实 WebKitGTK 里加载页面并采集三类证据：

  1. **握手**：页面是否发出 hello / ready（宿主点亮判据依赖它）
  2. **画面**：readPixels 的亮度分布 —— 全黑/全同色 = 没画出来
  3. **成本**：首帧与稳态的 GPU 时间（gl.finish 由页面内自报）

关键手法：把宿主的 message 处理在 `<head>` 里就装上，
早于模块脚本执行 —— 否则 hello/ready 会在监听器注册前就发出去，
探针会误判成"页面没发握手"（这个坑在宿主侧同样存在，已修）。
"""
import json
import os
import subprocess
import sys
import threading
import time
import http.server
import socketserver

REPO = "/wdata/wy/liquidio"
CANARY = os.path.join(REPO, "canary")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8981
RESULT = os.path.join(CANARY, "p70-result.json")

HARNESS = r"""<!doctype html><meta charset="utf-8"><title>p70</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
#f{width:100vw;height:100vh;border:0;display:block}</style>
<script>
// 必须在 iframe 加载前注册：hello/ready 可能早于 load 事件到达
window.__msgs = [];
window.addEventListener('message', function (e) {
  if (e.data && e.data.type) window.__msgs.push({ t: e.data.type, r: e.data.reason || '' , at: performance.now() });
});
</script>
<iframe id="f" src="/html/lit-mountain.html"></iframe>
<script>
(function () {
  var f = document.getElementById('f');
  var out = { messages: [], err: null, probes: [] };
  function done() {
    out.messages = window.__msgs.slice();
    fetch('http://127.0.0.1:__PORT__/', { method:'POST',
      headers:{'Content-Type':'application/json'}, body: JSON.stringify(out) }).catch(function(){});
  }
  f.addEventListener('load', function () {
    setTimeout(function () {
      // 取 iframe 内部状态：同源（都经本服务器 http 提供）故可直接访问
      try {
        var w = f.contentWindow, d = f.contentDocument;
        out.hasCanvas = !!(d.getElementById('gl'));
        out.errShown = d.getElementById('err') ?
          (getComputedStyle(d.getElementById('err')).display !== 'none') : null;
        out.errText = d.getElementById('err') ? d.getElementById('err').textContent.slice(0, 300) : '';
        /* ⚠ 不能在这里 drawImage 读画布：WebGL 默认 preserveDrawingBuffer=false，
           帧合成后内容已清空，外部任何时机读到的都是空白 —— 那会把正常页面
           误判成全黑（本探针第一版正是如此）。
           改读页面**自己在渲染帧内**完成的自检结果（写进 canvas 的 data 属性，
           因为 module 作用域外部取不到）。 */
        var cv = d.getElementById('gl');
        if (cv) out.canvasSize = [cv.width, cv.height];
        if (cv && cv.dataset.selfcheck) {
          try { out.probes.push(JSON.parse(cv.dataset.selfcheck)); }
          catch (e2) { out.err = 'selfcheck parse: ' + e2; }
        } else {
          out.err = '页面未上报首帧自检（data-selfcheck 缺失）';
        }
      } catch (e) { out.err = String(e); }
      done();
    }, 2500);
  });
})();
</script>
""".replace("__PORT__", str(PORT))


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=REPO, **kw)

    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/harness.html":
            body = HARNESS.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        # 静态文件：不返回目录列表
        fpath = os.path.join(REPO, p.lstrip("/"))
        if os.path.isfile(fpath):
            body = open(fpath, "rb").read()
            ext = fpath.rsplit(".", 1)[-1].lower()
            mime = {"html": "text/html; charset=utf-8",
                    "js": "text/javascript; charset=utf-8",
                    "mjs": "text/javascript; charset=utf-8",
                    "css": "text/css; charset=utf-8"}.get(ext, "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        open(RESULT, "w", encoding="utf-8").write(
            self.rfile.read(n).decode("utf-8", "replace"))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")
        threading.Thread(target=self.server.shutdown, daemon=True).start()


if os.path.exists(RESULT):
    os.remove(RESULT)

env = dict(os.environ)
env.setdefault("DISPLAY", ":1")
env.setdefault("GDK_BACKEND", "x11")

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("127.0.0.1", PORT), H) as httpd:
    mb = subprocess.Popen([MB, "--geometry=1280x800",
                           f"http://127.0.0.1:{PORT}/harness.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    threading.Timer(90, httpd.shutdown).start()
    try:
        httpd.serve_forever()
    finally:
        mb.terminate()
        try:
            mb.kill()
        except Exception:
            pass

if not os.path.exists(RESULT):
    print("TIMEOUT — 页面未回传")
    sys.exit(1)

d = json.load(open(RESULT, encoding="utf-8"))
print("messages:", [m["t"] for m in d.get("messages", [])])
for m in d.get("messages", []):
    if m.get("r"):
        print("  reason:", m["r"][:400])
print("canvasSize:", d.get("canvasSize"))
print("errShown:", d.get("errShown"), "| errText:", (d.get("errText") or "")[:300])
print("err:", d.get("err"))
for p in d.get("probes", []):
    print("probe:", p)

ok = True
types = [m["t"] for m in d.get("messages", [])]
if "hello" not in types:
    print("FAIL: 未收到 hello（宿主永远不会等 ready）")
    ok = False
if "ready" not in types:
    print("FAIL: 未收到 ready（首帧没画出来，或握手未发）")
    ok = False
if d.get("errShown"):
    print("FAIL: 页面显示了错误框")
    ok = False
pr = (d.get("probes") or [{}])[0]
# 页面自报的字段：maxLum（三处采样点的最大亮度）、litSamples（亮度>8 的采样点数）
# 判据说明：
#   · maxLum 低 ⇒ 全黑（渲染没产出）；
#   · litSamples 必须 > 0 ⇒ 至少有一块区域真的被照亮；
#   · 两者都有值说明「渲染帧内自检」跑过了 —— 这比外部读像素可信，
#     因为 WebGL 默认 preserveDrawingBuffer=false，外部读永远是空白。
if pr.get("maxLum") is None:
    print("FAIL: 页面未上报 maxLum")
    ok = False
else:
    if pr["maxLum"] < 20:
        print(f"FAIL: 画面最亮只有 {pr['maxLum']} —— 过暗，几乎全黑")
        ok = False
    if pr.get("litSamples", 0) <= 0:
        print("FAIL: 三个采样块全部无亮像素 —— 渲染未产出内容")
        ok = False
    if pr["maxLum"] > 250:
        print(f"WARN: 画面最亮 {pr['maxLum']} —— 可能过曝（夜间场景不该接近纯白）")
print("\n结论:", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 2)