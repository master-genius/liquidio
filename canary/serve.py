#!/usr/bin/env python3
"""探针结果接收服务：页面跑完 fetch POST 回来即落盘、随即退出。

为什么需要它（不是多此一举）：
  本机 DISPLAY 无窗口管理器，MiniBrowser 的窗口只有 10x10（未映射），
  `import -window` 截不到页面内容。让页面主动回传结果，绕开对窗口可见性的依赖。

用法：
    python3 canary/serve.py             # 结果落 probe-result.json（默认）
  服务在 http://127.0.0.1:8971/ 提供本目录静态文件，收到第一个 POST 后
  写入结果文件并退出。跑完一个探针后，把结果文件重命名归档再跑下一个。
"""
import http.server
import os
import socketserver
import sys
import threading

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8971
TIMEOUT = 300  # 兜底：5 分钟后自动退出，避免遗留进程

name = sys.argv[1] if len(sys.argv) > 1 else "probe"
RESULT = os.path.join(ROOT, f"{name}-result.json")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        pass  # 静音，避免噪音

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(n).decode("utf-8", "replace")
        with open(RESULT, "w", encoding="utf-8") as f:
            f.write(body)
        print(f"[recv] {len(body)} bytes -> {RESULT}", flush=True)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")
        threading.Thread(target=self.server.shutdown, daemon=True).start()


def main():
    if os.path.exists(RESULT):
        os.remove(RESULT)
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), Handler) as httpd:
        print(f"[serve] http://127.0.0.1:{PORT}/  (结果 -> {RESULT})", flush=True)
        threading.Timer(TIMEOUT, httpd.shutdown).start()
        httpd.serve_forever()
    print("[serve] stopped", flush=True)


if __name__ == "__main__":
    main()