#!/usr/bin/env python3
"""P69d：确认本机 WebKitGTK 能否拿到 **WebGL2** 上下文。

为什么这件事卡在路线 C 的门口：
  three.js 自 r163 起移除了 WebGL 1 渲染后端，只创建 `webgl2` 上下文
  （已在 html/three/three.module.min.js 里核实到唯一一处
    `ge(t,"webgl2")` 且无 webgl1 回退分支）。而内置的是 r181。
  P69c 探针报 `WebGL 1.0`，是因为它**主动请求**了 `getContext("webgl")`；
  这不能证明 webgl2 不可用，同样也不能证明可用。
  ⇒ 必须直接请求 webgl2 并实测，否则整个「three.js 重制」可能建在不存在的
     API 上。

附带确认三件 P3 要依赖的事：
  · webgl2 下的 GLSL 版本（决定着色器写法：#version 300 es 可用与否）
  · 浮点纹理 / 多采样渲染目标等 three 常用扩展
  · MaxTextureSize（决定能否一次性铺 3840×2400 离屏画布）
"""
import json
import os
import subprocess
import sys
import threading
import time
import http.server
import socketserver

CANARY = os.path.dirname(os.path.abspath(__file__))
PAGE = os.path.join(CANARY, "p69d.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8979
RESULT = os.path.join(CANARY, "p69d-result.json")

HTML = r"""<!doctype html><meta charset=utf-8><title>p69d webgl2</title>
<canvas id=c width=64 height=64></canvas>
<script>
var out = { ua: navigator.userAgent.slice(0,110), tries: {} };

function probe(name, attrs) {
  var cv = document.createElement('canvas');
  cv.width = 64; cv.height = 64;
  var gl = null, err = null;
  try { gl = cv.getContext(name, attrs || undefined); }
  catch (e) { err = String(e); }
  var r = { ok: !!gl, err: err };
  if (gl) {
    r.version = gl.getParameter(gl.VERSION);
    r.glsl = gl.getParameter(gl.SHADING_LANGUAGE_VERSION);
    r.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    r.maxRb = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
    r.maxVtxAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
    var d = gl.getExtension('WEBGL_debug_renderer_info');
    if (d) r.renderer = gl.getParameter(d.UNMASKED_RENDERER_WEBGL);
    r.isWebGL2 = (typeof WebGL2RenderingContext !== 'undefined')
                 && (gl instanceof WebGL2RenderingContext);
    // 扩展清单：只记录几个 P3 会依赖的
    var ex = gl.getSupportedExtensions() || [];
    r.extCount = ex.length;
    r.ext = {
      colorBufferFloat: ex.indexOf('EXT_color_buffer_float') >= 0,
      colorBufferHalfFloat: ex.indexOf('EXT_color_buffer_half_float') >= 0,
      floatLinear: ex.indexOf('OES_texture_float_linear') >= 0,
      dERIVATIVES: ex.indexOf('OES_standard_derivatives') >= 0,
      vtxArray: ex.indexOf('OES_vertex_array_object') >= 0,
      u32: ex.indexOf('OES_element_index_uint') >= 0,
      aniso: ex.indexOf('EXT_texture_filter_anisotropic') >= 0,
    };
    // 真正编译一段 GLSL ES 1.00 与 3.00 着色器，验证写法可行
    function tryShader(src, tag) {
      var s = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(s, src); gl.compileShader(s);
      var ok = gl.getShaderParameter(s, gl.COMPILE_STATUS);
      return { tag: tag, ok: !!ok, log: ok ? '' : String(gl.getShaderInfoLog(s)).slice(0,200) };
    }
    r.shaders = [];
    r.shaders.push(tryShader(
      'precision highp float; void main(){ gl_FragColor = vec4(1.0); }', 'es100'));
    r.shaders.push(tryShader(
      '#version 300 es\nprecision highp float; out vec4 o; void main(){ o = vec4(1.0); }',
      'es300'));
  }
  out.tries[name + (attrs ? '-attrs' : '')] = r;
  return r;
}

// 1) 默认属性请求 webgl2 —— three.js 真实走的路径
probe('webgl2');
// 2) 带 three 常用属性的 webgl2（antialias / alpha:false）
probe('webgl2', { alpha: false, antialias: true, depth: true, stencil: false,
                  powerPreference: 'high-performance', preserveDrawingBuffer: false });
// 3) 再问一次 webgl1 作对照
probe('webgl');
probe('experimental-webgl');

// 4) 同一 canvas 先 webgl2 后 webgl 是否会互相顶掉（three 双探测的常见坑）
(function () {
  var cv = document.createElement('canvas');
  var a = cv.getContext('webgl2');
  var b = cv.getContext('webgl');
  out.contextReuse = { webgl2First: !!a, webglAfterWebgl2: !!b,
                       sameObject: a === b };
})();

fetch('http://127.0.0.1:__PORT__/', { method:'POST',
  headers:{'Content-Type':'application/json'}, body: JSON.stringify(out) }).catch(function(){});
</script>
""".replace("__PORT__", str(PORT))

open(PAGE, "w", encoding="utf-8").write(HTML)
if os.path.exists(RESULT):
    os.remove(RESULT)

env = dict(os.environ)
env.setdefault("DISPLAY", ":1")
env.setdefault("GDK_BACKEND", "x11")


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=CANARY, **kw)

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        open(RESULT, "w", encoding="utf-8").write(
            self.rfile.read(n).decode("utf-8", "replace"))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")
        threading.Thread(target=self.server.shutdown, daemon=True).start()


socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("127.0.0.1", PORT), H) as httpd:
    mb = subprocess.Popen([MB, "--geometry=800x600", f"http://127.0.0.1:{PORT}/p69d.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    threading.Timer(60, httpd.shutdown).start()
    got = False
    deadline = time.time() + 60
    try:
        httpd.serve_forever()
        got = os.path.exists(RESULT)
    finally:
        mb.terminate()
        try:
            mb.kill()
        except Exception:
            pass

if not got:
    print("TIMEOUT — 页面未回传")
    sys.exit(1)

d = json.load(open(RESULT, encoding="utf-8"))
print("UA:", d["ua"])
print("contextReuse:", d.get("contextReuse"))
for k, v in d["tries"].items():
    print(f"\n--- {k} ---")
    print("  ok:", v["ok"], "| err:", v["err"])
    if v["ok"]:
        print("  version:", v["version"], "| isWebGL2:", v["isWebGL2"])
        print("  glsl:", v["glsl"])
        print("  maxTex:", v["maxTex"], "| maxRb:", v["maxRb"],
              "| vtxAttribs:", v["maxVtxAttribs"], "| ext:", v["extCount"])
        print("  renderer:", v.get("renderer"))
        print("  ext:", {a: b for a, b in v["ext"].items() if b})
        print("  shaders:", v["shaders"])