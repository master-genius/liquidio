#!/usr/bin/env python3
"""P71：把 lit-mountain.html 的真实画面截出来，供目视验收。

为什么不能只看数值：P70 只证明「不是全黑、有亮像素」。构图、层次、
树木形态这些只能看。而 WebGL 画布在帧外读不到，所以页面必须在渲染时
自己把像素导出 —— 做法是加一个 `?shot=1` 开关，页面据此在首帧后
把 readPixels 的结果编码成 PNG data URL 发回宿主。

输出：canary/p71-shot.png
"""
import base64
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
PORT = 8983
RESULT = os.path.join(CANARY, "p71-shot.json")
OUT_PNG = os.path.join(CANARY, "p71-shot.png")

HARNESS = r"""<!doctype html><meta charset="utf-8"><title>p71</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
#f{width:1600px;height:1000px;border:0;display:block}</style>
<script>
window.__shot = null;
window.addEventListener('message', function (e) {
  if (e.data && e.data.type === 'shot') window.__shot = e.data.png;
  if (e.data && e.data.type === 'fail') window.__fail = e.data.reason;
});
</script>
<iframe id="f" src="/html/lit-mountain.html?shot=1&cb=__CB__"></iframe>
<script>
(function () {
  var f = document.getElementById('f');
  f.addEventListener('load', function () {
    var tries = 0;
    var iv = setInterval(function () {
      tries++;
      if (window.__shot || window.__fail || tries > 60) {
        clearInterval(iv);
        fetch('http://127.0.0.1:__PORT__/', { method:'POST',
          headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ png: window.__shot ? window.__shot.length : 0,
                                 data: window.__shot || null,
                                 fail: window.__fail || null }) }).catch(function(){});
      }
    }, 250);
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
            # cache-bust：每次运行给 iframe 一个不同的查询串。
            # WebKit 对同一 URL 会命中缓存，导致改了页面却截出旧图 ——
            # 这个坑会让整套视觉验收完全失效（表现为"怎么改截图都不变"）。
            cb = str(int(time.time() * 1000))
            body = HARNESS.replace("__CB__", cb).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        fpath = os.path.join(REPO, p.lstrip("/"))
        if os.path.isfile(fpath):
            body = open(fpath, "rb").read()
            ext = fpath.rsplit(".", 1)[-1].lower()
            mime = {"html": "text/html; charset=utf-8",
                    "js": "text/javascript; charset=utf-8",
                    "css": "text/css; charset=utf-8"}.get(ext, "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", mime)
            # 静态资源一律禁缓存：否则改完页面截出来的还是旧图
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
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
    mb = subprocess.Popen([MB, "--geometry=1700x1100",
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
    print("TIMEOUT")
    sys.exit(1)
d = json.load(open(RESULT, encoding="utf-8"))
if d.get("fail"):
    print("页面报告失败:", d["fail"])
    sys.exit(2)
if not d.get("data"):
    print("未收到截图数据")
    sys.exit(3)
b64 = d["data"].split(",", 1)[-1]
open(OUT_PNG, "wb").write(base64.b64decode(b64))
print(f"saved {OUT_PNG} ({os.path.getsize(OUT_PNG)} bytes)")