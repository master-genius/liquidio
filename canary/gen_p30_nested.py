#!/usr/bin/env python3
"""P30：验证 SVG 内嵌 data: URI 图片能否在当前 WebKitGTK 上渲染。

这是烘焙方案的地基。若「data:image/svg+xml 里再嵌 data:image/*」不被支持，
那所有烘焙出来的图都是空白，之前测到的高帧率也就毫无意义（测的是空图）。

测 4 种组合：
  href       + png
  xlink:href + png
  href       + webp
  xlink:href + webp

判据：把 svg 载入 <img> → 画到 canvas → 读中心像素颜色。
      出现品红（255,0,255）即成功，全透明/全黑即失败。
"""
import base64
import json
import os
import subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "p30-nested.html")
TMP = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/p30"


def make_solid(fmt, path):
    subprocess.run(
        ["magick", "-size", "64x64", "xc:magenta", path], check=True
    )
    return open(path, "rb").read()


def main():
    os.makedirs(TMP, exist_ok=True)
    png = make_solid("png", os.path.join(TMP, "s.png"))
    webp = make_solid("webp", os.path.join(TMP, "s.webp"))
    png_u = "data:image/png;base64," + base64.b64encode(png).decode()
    webp_u = "data:image/webp;base64," + base64.b64encode(webp).decode()

    def svg(kind, uri):
        head = ('<svg xmlns="http://www.w3.org/2000/svg" '
                'xmlns:xlink="http://www.w3.org/1999/xlink" '
                'width="100" height="100">')
        if kind == "href":
            body = f'<image x="0" y="0" width="100" height="100" href="{uri}"/>'
        else:
            body = (f'<image x="0" y="0" width="100" height="100" '
                    f'xlink:href="{uri}"/>')
        return head + body + "</svg>"

    cases = {
        "href_png": svg("href", png_u),
        "xlink_png": svg("xlink", png_u),
        "href_webp": svg("href", webp_u),
        "xlink_webp": svg("xlink", webp_u),
    }
    urls = {
        k: "data:image/svg+xml;base64," + base64.b64encode(v.encode()).decode()
        for k, v in cases.items()
    }

    body = f"""
const URLS = {json.dumps(urls)};
const q = {{}}, notes = [];

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

whenReady(async () => {{
  for (const k of Object.keys(URLS)) {{
    const im = new Image();
    // 超时兜底：内嵌 data URI 加载失败时，WebKit 可能既不触发 load 也不触发 error，
    // 没有这层保护页面会永久挂起（实测踩过）。
    const ok = await new Promise((res) => {{
      let done = false;
      const finish = (v) => {{ if (!done) {{ done = true; res(v); }} }};
      im.onload = () => finish(true);
      im.onerror = () => finish(false);
      setTimeout(() => finish("timeout"), 4000);
      im.src = URLS[k];
    }});
    if (ok !== true) {{
      q[k] = {{ loaded: false, why: ok }};
      notes.push(k + ": " + (ok === "timeout" ? "4s 内无任何回调（挂起）" : "加载失败"));
      continue;
    }}
    const c = document.createElement("canvas");
    c.width = 100; c.height = 100;
    const g = c.getContext("2d", {{ willReadFrequently: true }});
    g.clearRect(0, 0, 100, 100);
    g.drawImage(im, 0, 0, 100, 100);
    const d = g.getImageData(50, 50, 1, 1).data;
    const rgba = [d[0], d[1], d[2], d[3]];
    const isMagenta = d[0] > 200 && d[1] < 60 && d[2] > 200 && d[3] > 200;
    q[k] = {{ loaded: true, center: rgba, rendered: isMagenta }};
    notes.push(k + ": 中心像素 " + rgba.join(",") + (isMagenta ? " ✓ 渲染成功" : " ✗ 未渲染"));
  }}
  fetch("/probe-result.json", {{ method: "POST", body: JSON.stringify({{ ok: true, q, notes }}) }});
}});
"""
    html = ('<!doctype html><meta charset="utf-8"><title>P30</title>'
            f"<script>{body}</script>")
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"[gen] {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()