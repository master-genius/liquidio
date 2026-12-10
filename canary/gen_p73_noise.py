#!/usr/bin/env python3
"""P73：确认 shader 里的 fbm/ridge 噪声**到底有没有产生空间变化**。

背景：反复提高振幅后，画面纹理的 std-dev 始终停在 4/255 左右，
      与振幅设定（26/255）完全不符。这说明问题不在振幅，
      而在「噪声采样值本身几乎是常数」。

三个必须分开验证的假设：
  A. 噪声函数本身正常 —— 直接输出 noise(uv*N) 到屏幕，看是否有图案
  B. 世界坐标 vWp 精度不足 —— 山在 z=-45~-140，若 position 是 float32
     且经过 modelMatrix，大数值下的 hash(sin(x*78)) 会退化
  C. 振幅被后续运算吃掉 —— 例如 c += vec3(shade)/255 之后又乘以 <1 的系数

用一个 480x300 的画布，分别渲染三个测试材质，各读 sd。
"""
import json
import os
import subprocess
import sys
import threading
import http.server
import socketserver

REPO = "/wdata/wy/liquidio"
CANARY = os.path.join(REPO, "canary")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8991
RESULT = os.path.join(CANARY, "p73-result.json")

PROBE = r"""<!doctype html><meta charset="utf-8"><title>p73</title>
<style>html,body{margin:0;background:#000}canvas{display:block}</style>
<canvas id="c" width="480" height="300"></canvas>
<script type="importmap">{"imports":{"three":"/html/three/three.module.min.js"}}</script>
<script type="module">
const out = { tests: {} };
function send(){ fetch('http://127.0.0.1:__PORT__/', {method:'POST',
  headers:{'Content-Type':'application/json'}, body: JSON.stringify(out)}).catch(()=>{}); }

import * as THREE from 'three';
THREE.ColorManagement.enabled = false;

const W = 480, H = 300;
const cv = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({canvas: cv, antialias: false});
renderer.setSize(W, H, false);
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
const gl = renderer.getContext();

const cam = new THREE.PerspectiveCamera(50, W/H, 0.1, 2000);
const EYE = new THREE.Vector3(0, 1.7, 9);
cam.position.copy(EYE);
cam.lookAt(new THREE.Vector3(0, 1.7, -40));
cam.updateMatrixWorld();
cam.updateProjectionMatrix();

const NOISE = `
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(hash(i), hash(i+vec2(1.0,0.0)), f.x),
             mix(hash(i+vec2(0.0,1.0)), hash(i+vec2(1.0,1.0)), f.x), f.y);
}
float fbm(vec2 p, float oct){
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 7; i++) {
    if (float(i) >= oct) break;
    s += a * vnoise(p); p *= 2.03; a *= 0.5;
  }
  return s;
}`;

function measure(label, mat, geo, pos) {
  const scene = new THREE.Scene();
  const m = new THREE.Mesh(geo, mat);
  if (pos) m.position.copy(pos);
  scene.add(m);
  renderer.render(scene, cam);
  const px = new Uint8Array(W*H*4);
  gl.readPixels(0,0,W,H,gl.RGBA,gl.UNSIGNED_BYTE,px);
  let sum=0, sum2=0, n=0, mn=255, mx=0;
  for (let i=0;i<W*H;i++){
    const l = px[i*4]*0.2126+px[i*4+1]*0.7152+px[i*4+2]*0.0722;
    sum+=l; sum2+=l*l; n++; if(l<mn)mn=l; if(l>mx)mx=l;
  }
  const mean = sum/n;
  const sd = Math.sqrt(Math.max(0, sum2/n - mean*mean));
  out.tests[label] = { mean:+mean.toFixed(2), sd:+sd.toFixed(2),
                       min:+mn.toFixed(1), max:+mx.toFixed(1) };
}

// ---- A. 平面 + 屏幕空间 UV 噪声（不涉及世界坐标精度）----
const planeG = new THREE.PlaneGeometry(400, 260);
const mkMat = (fs, us) => new THREE.ShaderMaterial({
  uniforms: us || {},
  vertexShader: `varying vec2 vUv; varying vec3 vWp;
    void main(){ vUv=uv; vec4 wp=modelMatrix*vec4(position,1.0); vWp=wp.xyz;
    gl_Position=projectionMatrix*viewMatrix*wp; }`,
  fragmentShader: `precision highp float; varying vec2 vUv; varying vec3 vWp;
    ${NOISE}
    ${fs}`,
});

measure('A_uv_noise_20x', mkMat(`
  uniform float uAmp;
  void main(){ float n=fbm(vUv*20.0,5.0); gl_FragColor=vec4(vec3(n),1.0); }`), planeG, new THREE.Vector3(0,1.7,-60));

measure('A_uv_noise_2x', mkMat(`
  void main(){ float n=fbm(vUv*2.0,5.0); gl_FragColor=vec4(vec3(n),1.0); }`), planeG, new THREE.Vector3(0,1.7,-60));

// ---- B. 世界坐标噪声（模拟山体：z 很大）----
measure('B_world_z60', mkMat(`
  void main(){ float n=fbm(vWp.xz*1.1,5.0); gl_FragColor=vec4(vec3(n),1.0); }`), planeG, new THREE.Vector3(0,1.7,-60));

measure('B_world_z140', mkMat(`
  void main(){ float n=fbm(vWp.xz*1.1,5.0); gl_FragColor=vec4(vec3(n),1.0); }`), planeG, new THREE.Vector3(0,1.7,-140));

// ---- C. 世界坐标 + 大尺度（模拟山的真实尺寸）----
measure('C_world_x400', mkMat(`
  void main(){ float n=fbm(vWp.xz*1.1,5.0); gl_FragColor=vec4(vec3(n),1.0); }`),
  new THREE.PlaneGeometry(420, 40), new THREE.Vector3(0, 12, -140));

// ---- D. 直接输出 hash 值，验证高精度 ----
measure('D_hash_raw', mkMat(`
  void main(){ float h=hash(vWp.xz); gl_FragColor=vec4(vec3(h),1.0); }`), planeG, new THREE.Vector3(0,1.7,-140));

// ---- E. 与山体一致的基色 + 噪声叠加（看 sd 是否被压）----
measure('E_color_plus_noise', mkMat(`
  void main(){
    vec3 c = vec3(10.0/255.0, 18.0/255.0, 24.0/255.0);
    float rav=fbm(vWp.xz*1.1,5.0);
    c += vec3((rav-0.5)*26.0/255.0);
    gl_FragColor=vec4(c,1.0);
  }`), planeG, new THREE.Vector3(0,1.7,-140));

send();
</script>
"""


class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=REPO, **kw)

    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/probe.html":
            body = PROBE.replace("__PORT__", str(PORT)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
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
            self.send_header("Cache-Control", "no-store")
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
    mb = subprocess.Popen([MB, "--geometry=700x500", f"http://127.0.0.1:{PORT}/probe.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    threading.Timer(60, httpd.shutdown).start()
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
print(f"{'test':<22}{'mean':>8}{'sd':>8}{'min':>8}{'max':>8}")
for k, v in d["tests"].items():
    print(f"{k:<22}{v['mean']:>8}{v['sd']:>8}{v['min']:>8}{v['max']:>8}")
print()
print("判读：")
print("  A 两组 sd 都应很大（>30）→ 噪声函数本身正常")
print("  B 若 z=-140 的 sd 远小于 z=-60 → 世界坐标精度问题")
print("  E 的 sd 应约等于 26/4≈7（正弦型噪声四分位差），若远小于此 → 振幅被吃")