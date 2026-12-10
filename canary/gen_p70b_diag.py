#!/usr/bin/env python3
"""P70b：诊断 lit-mountain.html 画面过暗的根因。

P70 实测：maxLum=7.7、litSamples=0 —— 画面几乎全黑。
这不是探针问题（自检在渲染帧内读，是可信的），而是场景本身的问题。

逐项排查（每一维单独输出，避免"改了一堆不知道哪条生效"）：
  1. 相机到底看向哪：把几个世界坐标点投影到屏幕，看是否落在视口内
  2. 每类物体是否真的在视锥里：包围盒 vs camera frustum
  3. 材质是否被雾吃光：临时关雾后的亮度
  4. 天空球是否包住了相机

输出为逐项读数，不做修法猜测。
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
PORT = 8982
RESULT = os.path.join(CANARY, "p70b-result.json")

# 探针页：直接 import three，重建与 lit-mountain 相同的关键参数并逐项检查
PROBE = r"""<!doctype html><meta charset="utf-8"><title>p70b</title>
<style>html,body{margin:0;background:#111}canvas{display:block}</style>
<canvas id="c" width="640" height="400"></canvas>
<script type="importmap">{"imports":{"three":"/html/three/three.module.min.js"}}</script>
<script type="module">
const out = { steps: {} };
function send(){ fetch('http://127.0.0.1:__PORT__/', {method:'POST',
  headers:{'Content-Type':'application/json'}, body: JSON.stringify(out)}).catch(()=>{}); }

let THREE;
try { THREE = await import('three'); }
catch(e){ out.fatal = 'three load: '+e; send(); throw e; }
out.rev = THREE.REVISION;

const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({canvas, antialias:true});
renderer.setClearColor(0x000000, 1);

// --- 与 lit-mountain 完全相同的相机 ---
const camera = new THREE.PerspectiveCamera(50, 640/400, 0.5, 900);
const EYE = new THREE.Vector3(0, 2.2, 8);
const TGT = new THREE.Vector3(0, 3.4, -40);
camera.position.copy(EYE);
camera.lookAt(TGT);
camera.updateMatrixWorld();
camera.updateProjectionMatrix();

// 1) 关键世界坐标点投影到 NDC：是否落在 [-1,1] 内
const pts = {
  'moon(-14,15.5,-78)': new THREE.Vector3(-14, 15.5, -78),
  'ridge far crest(0,17,-78)': new THREE.Vector3(0, 17, -78),
  'ridge mid crest(0,11.5,-52)': new THREE.Vector3(0, 11.5, -52),
  'field near(0,0,2)': new THREE.Vector3(0, 0, 2),
  'field mid(0,0,-30)': new THREE.Vector3(0, 0, -30),
  'tree at(-20,7,-12)': new THREE.Vector3(-20, 7, -12),
  'chimney(-13.5,3.6,-22)': new THREE.Vector3(-13.5, 3.6, -22),
};
out.steps.ndc = {};
for (const [k, v] of Object.entries(pts)) {
  const p = v.clone().project(camera);
  out.steps.ndc[k] = { x:+p.x.toFixed(3), y:+p.y.toFixed(3), z:+p.z.toFixed(3),
                       onScreen: Math.abs(p.x)<=1 && Math.abs(p.y)<=1 && p.z<1 };
}

// 2) 地平线落在屏幕哪个高度：投射一个无穷远、水平方向的点
{
  const far = new THREE.Vector3(0, EYE.y, -1e5);
  const p = far.clone().project(camera);
  out.steps.horizonNdcY = +p.y.toFixed(3);
}

// 3) 天空球：半径 600，相机在球内？取球上一个方向的顶点是否被背面裁掉
{
  const geo = new THREE.SphereGeometry(600, 16, 12);
  const mat = new THREE.MeshBasicMaterial({ color: 0xff0000, side: THREE.BackSide });
  const m = new THREE.Mesh(geo, mat);
  const scene = new THREE.Scene();
  scene.add(m);
  renderer.render(scene, camera);
  const gl = renderer.getContext();
  const px = new Uint8Array(4*64*64);
  gl.readPixels(288, 168, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let r=0; for (let i=0;i<64*64;i++) r += px[i*4];
  out.steps.skySphereRed = +(r/(64*64)).toFixed(1);
  out.steps.skySphereVisible = (r/(64*64)) > 100;
}

// 4) 一个明确的发光平面：确认渲染管线本身正常
{
  const scene = new THREE.Scene();
  const grid = new THREE.GridHelper(60, 12, 0xffffff, 0x777777);
  grid.position.y = 0;
  scene.add(grid);
  renderer.render(scene, camera);
  const gl = renderer.getContext();
  const px = new Uint8Array(4*640*400);
  gl.readPixels(0,0,640,400,gl.RGBA,gl.UNSIGNED_BYTE,px);
  let sum=0, max=0, lit=0;
  for (let i=0;i<640*400;i++){
    const l = px[i*4]*0.2126+px[i*4+1]*0.7152+px[i*4+2]*0.0722;
    sum+=l; if(l>max)max=l; if(l>8)lit++;
  }
  out.steps.gridMean = +(sum/(640*400)).toFixed(2);
  out.steps.gridMax = +max.toFixed(1);
  out.steps.gridLitPct = +(lit/(640*400)*100).toFixed(1);
}

// 5) 天空球本身（深色）在不加雾时的亮度
{
  const scene = new THREE.Scene();
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite:false,
    uniforms:{ uHoriz:{value:new THREE.Color(0x183033)}, uTop:{value:new THREE.Color(0x060b0f)} },
    vertexShader:`varying vec3 vD; void main(){ vD=normalize(position);
      gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);} `,
    fragmentShader:`precision highp float; varying vec3 vD;
      uniform vec3 uHoriz, uTop;
      void main(){ float h=clamp(vD.y*1.35+0.10,0.0,1.0);
        gl_FragColor=vec4(mix(uHoriz,uTop,smoothstep(0.0,1.0,h)),1.0);} `,
  });
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(600,16,12), mat));
  renderer.render(scene, camera);
  const gl = renderer.getContext();
  const px = new Uint8Array(4*640*400);
  gl.readPixels(0,0,640,400,gl.RGBA,gl.UNSIGNED_BYTE,px);
  let sum=0,max=0;
  for(let i=0;i<640*400;i++){
    const l=px[i*4]*0.2126+px[i*4+1]*0.7152+px[i*4+2]*0.0722;
    sum+=l; if(l>max)max=l;
  }
  out.steps.skyMean = +(sum/(640*400)).toFixed(2);
  out.steps.skyMax = +max.toFixed(1);
}

// 6) 山的色值换算：0x090f14 在 sRGB 下换算成 0..255 是多少
{
  const c = new THREE.Color(0x090f14);
  out.steps.hillFarRGB = [+(c.r*255).toFixed(1), +(c.g*255).toFixed(1), +(c.b*255).toFixed(1)];
  const lum = (c.r*0.2126 + c.g*0.7152 + c.b*0.0722) * 255;
  out.steps.hillFarLum = +lum.toFixed(2);
  const f = new THREE.Color(0x2a3140);
  out.steps.fieldRGB = [+(f.r*255).toFixed(1), +(f.g*255).toFixed(1), +(f.b*255).toFixed(1)];
  out.steps.fieldLum = +((f.r*0.2126+f.g*0.7152+f.b*0.0722)*255).toFixed(2);
  out.colorManagement = THREE.ColorManagement ? THREE.ColorManagement.enabled : null;
  out.outputColorSpace = String(renderer.outputColorSpace);
  out.toneMapping = renderer.toneMapping;
}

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
    mb = subprocess.Popen([MB, "--geometry=800x600", f"http://127.0.0.1:{PORT}/probe.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    threading.Timer(70, httpd.shutdown).start()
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
print(json.dumps(json.load(open(RESULT, encoding="utf-8")), ensure_ascii=False, indent=1))