#!/usr/bin/env python3
"""P29：把原始版与优化版各渲一张静态 PNG，供肉眼比对 + 像素差异图。

统计量能说明"有多少差异"，但不能说明"差异长什么样"。
裁切错位会在云边缘形成亮/暗镶边，那必须看图才认得出。
"""
import base64
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
BAKED = os.path.join(REPO, "svgs", "lit-mountain.svg")
ORIG = os.path.join(REPO, "svgs", "lit-mountain.vector.svg")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
OUTDIR = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/parity"


def durl(t):
    return "data:image/svg+xml;base64," + base64.b64encode(t.encode()).decode()


def main():
    os.makedirs(OUTDIR, exist_ok=True)
    orig = open(ORIG, encoding="utf-8").read()
    baked = open(BAKED, encoding="utf-8").read()

    body = f"""
const SRC = {{ orig: {json.dumps(durl(orig))}, baked: {json.dumps(durl(baked))} }};
const q = {{}}, notes = [];
const W = 1920, H = 1200;

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

function grab(img) {{
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  g.clearRect(0, 0, W, H);
  g.drawImage(img, 0, 0, W, H);
  return c.toDataURL("image/png").split(",")[1];
}}

whenReady(async () => {{
  for (const k of ["orig", "baked"]) {{
    const im = new Image();
    im.src = SRC[k];
    await new Promise((res) => {{ im.complete ? res() : (im.onload = res); im.onerror = res; }});
    await new Promise((r) => setTimeout(r, 500));
    q[k] = grab(im);
    notes.push(k + " 已截图");
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: false, q, notes: notes.concat(["异常: " + e]) }}) }});
}});
"""
    html = ('<!doctype html><meta charset="utf-8"><title>P29</title>'
            f"<script>{body}</script>")
    page = os.path.join(ROOT, "p29-shot.html")
    with open(page, "w", encoding="utf-8") as f:
        f.write(html)

    result = os.path.join(ROOT, "p29-result.json")
    if os.path.exists(result):
        os.remove(result)
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "serve.py"), "p29"],
                           cwd=ROOT, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
    time.sleep(1.5)
    env = dict(os.environ, DISPLAY=os.environ.get("DISPLAY", ":1"), GDK_BACKEND="x11")
    mb = subprocess.Popen([MB, "http://127.0.0.1:8971/p29-shot.html"],
                          env=env, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL)
    try:
        for _ in range(120):
            if os.path.exists(result):
                break
            time.sleep(1)
        if not os.path.exists(result):
            raise SystemExit("超时")
        data = json.load(open(result, encoding="utf-8"))
        if not data.get("ok"):
            raise SystemExit(f"失败: {data.get('notes')}")
        for k, v in data["q"].items():
            p = os.path.join(OUTDIR, f"{k}.png")
            with open(p, "wb") as f:
                f.write(base64.b64decode(v))
            print(f"[out] {p}")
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