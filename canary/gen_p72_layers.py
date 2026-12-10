#!/usr/bin/env python3
"""P72：逐个渲染 lit-mountain 的每个图层，读像素判定「到底谁没画出来」。

背景：P71 截图显示画面粗糙 —— 树干碎裂成黑块、月亮不见、地面是平涂青色、
没有农舍与云。数值自检却是 PASS（maxLum 44、litSamples 768），说明
「有内容」不等于「内容对」。必须逐个对象隔离验证。

方法：不加载整页，而是在探针页里按 lit-mountain 的参数**逐个重建**
每一层，单独渲染到同一相机，读中心区像素统计。这样每一项的
「在/不在」是确定的，不受其它层遮挡影响。

同时验证两个几何假设：
  · 田野网格的绕序（背面剔除会让它完全消失，露出天空球下半部）
  · 山脊网格的绕序（若同样朝下却仍可见，说明我的符号推导有误）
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
PORT = 8984
RESULT = os.path.join(CANARY, "p72-result.json")

PROBE = r"""<!doctype html><meta charset="utf-8"><title>p72</title>
<style>html,body{margin:0;background:#000}canvas{display:block}</style>
<canvas id="c" width="480" height="300"></canvas>
<script type="importmap">{"imports":{"three":"/html/three/three.module.min.js"}}</script>
<script type="module">
const out = { layers: {}, notes: [] };
function send(){ fetch('http://127.0.0.1:__PORT__/', {method:'POST',
  headers:{'Content-Type':'application/json'}, body: JSON.stringify(out)}).catch(()=>{}); }

let THREE;
try { THREE = await import('three'); } catch(e){ out.fatal='three: '+e; send(); throw e; }
THREE.ColorManagement.enabled = false;

const W = 480, H = 300;
const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias:false });
renderer.setSize(W, H, false);
renderer.setClearColor(0x000000, 1);
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;

const cam = new THREE.PerspectiveCamera(50, W/H, 0.5, 900);
const EYE = new THREE.Vector3(0, 2.2, 8);
const TGT = new THREE.Vector3(0, 3.4, -40);
cam.position.copy(EYE);
cam.lookAt(TGT);
cam.updateMatrixWorld();
cam.updateProjectionMatrix();

const gl = renderer.getContext();

/** 渲染一个对象，返回像素统计（中心区域 + 全屏） */
function measure(label, obj) {
  const scene = new THREE.Scene();
  if (obj) scene.add(obj);
  renderer.render(scene, cam);
  const px = new Uint8Array(W*H*4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let sum=0, max=0, lit=0, uniq=new Set();
  for (let i=0;i<W*H;i++){
    const l = px[i*4]*0.2126+px[i*4+1]*0.7152+px[i*4+2]*0.0722;
    sum+=l; if(l>max)max=l; if(l>8)lit++;
    uniq.add((px[i*4]>>3)*256 + (px[i*4+1]>>3)*16 + (px[i*4+2]>>3));
  }
  // 中心 40x40 区域（画面正中，山/月/地面都经过这里）
  let cSum=0, cN=0;
  const cx=W/2|0, cy=H/2|0;
  for(let y=cy-20;y<cy+20;y++) for(let x=cx-20;x<cx+20;x++){
    const i=(y*W+x)*4;
    cSum += px[i]*0.2126+px[i+1]*0.7152+px[i+2]*0.0722; cN++;
  }
  // 下部 1/4（地面区）
  let bSum=0, bN=0;
  for(let y=0;y<H/4;y++) for(let x=0;x<W;x++){
    const i=(y*W+x)*4;
    bSum += px[i]*0.2126+px[i+1]*0.7152+px[i+2]*0.0722; bN++;
  }
  out.layers[label] = {
    mean:+(sum/(W*H)).toFixed(2), max:+max.toFixed(1),
    litPct:+(lit/(W*H)*100).toFixed(1), uniq:uniq.size,
    centerMean:+(cSum/cN).toFixed(2), bottomMean:+(bSum/bN).toFixed(2),
  };
  return out.layers[label];
}

// ---------- 1. 空场景（基线） ----------
measure('00-empty', null);

// ---------- 2. 天空球（BackSide，半径 600） ----------
{
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite:false,
    uniforms:{},
    vertexShader:`varying vec3 vD; void main(){ vD=normalize(position);
      gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);} `,
    fragmentShader:`precision highp float; varying vec3 vD;
      void main(){ float h=clamp(vD.y*1.35+0.10,0.0,1.0);
        vec3 c=mix(vec3(0.094,0.188,0.200), vec3(0.024,0.043,0.059), smoothstep(0.0,1.0,h));
        gl_FragColor=vec4(c,1.0);} `,
  });
  measure('01-sky', new THREE.Mesh(new THREE.SphereGeometry(600,32,24), mat));
}

// ---------- 3. 田野：按 lit-mountain 原样重建，先测原绕序 ----------
function fieldGeo(flip) {
  const NX=100, NY=100, pos=[], idx=[];
  for (let j=0;j<=NY;j++) for (let i=0;i<=NX;i++){
    const u=(i/NX)*2-1, v=j/NY;
    const z = 2 - v*56, x = u*(14 + v*105);
    let y = Math.sin(x*0.09)*0.20 + Math.sin(z*0.17)*0.12;
    y -= Math.max(0,1-Math.abs(x)*0.115)*0.09;
    pos.push(x,y,z);
  }
  for (let j=0;j<NY;j++) for (let i=0;i<NX;i++){
    const a=j*(NX+1)+i;
    if (flip) idx.push(a, a+1, a+NX+1, a+1, a+NX+2, a+NX+1);
    else      idx.push(a, a+NX+1, a+1, a+1, a+NX+1, a+NX+2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos,3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
const flatMat = () => new THREE.MeshBasicMaterial({ color: 0x2a3140, side: THREE.FrontSide });
measure('02-field-origWinding', new THREE.Mesh(fieldGeo(false), flatMat()));
measure('03-field-flippedWinding', new THREE.Mesh(fieldGeo(true), flatMat()));
measure('04-field-DoubleSide', new THREE.Mesh(fieldGeo(false),
  new THREE.MeshBasicMaterial({ color: 0x2a3140, side: THREE.DoubleSide })));

// ---------- 4. 山脊：原绕序 ----------
function ridgeGeo(flip) {
  const width=190, depth=26, amp=17, seed=1.7, p=1.5, z=-78, NX=120, NY=8;
  const pos=[], idx=[];
  for (let j=0;j<=NY;j++) for (let i=0;i<=NX;i++){
    const u=(i/NX)*2-1, d=Math.abs(u);
    let h=Math.pow(Math.max(0,1-d),p)*amp;
    let f=1,a=amp*0.30;
    for(let k=0;k<5;k++){
      h += Math.sin(u*f*5.1+seed)*a*Math.max(0,1-d*0.6);
      h += Math.sin(u*f*13.7+seed*2.3)*a*0.4*Math.max(0,1-d);
      f*=1.9; a*=0.52;
    }
    const v=j/NY;
    pos.push(u*width*0.5, h*(1-v), z-v*depth);
  }
  for (let j=0;j<NY;j++) for (let i=0;i<NX;i++){
    const a=j*(NX+1)+i;
    if (flip) idx.push(a, a+1, a+NX+1, a+1, a+NX+2, a+NX+1);
    else      idx.push(a, a+NX+1, a+1, a+1, a+NX+1, a+NX+2);
  }
  const g=new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos,3));
  g.setIndex(idx); g.computeVertexNormals();
  return g;
}
measure('05-ridge-orig', new THREE.Mesh(ridgeGeo(false),
  new THREE.MeshBasicMaterial({color:0x335566})));
measure('06-ridge-flipped', new THREE.Mesh(ridgeGeo(true),
  new THREE.MeshBasicMaterial({color:0x335566})));

// ---------- 5. 月亮：原参数（球半径 3.1，位置 -14,15.5,-78） ----------
measure('07-moon-sphere', (() => {
  const m = new THREE.Mesh(new THREE.SphereGeometry(3.1, 32, 24),
    new THREE.MeshBasicMaterial({color:0xfcfef8}));
  m.position.set(-14, 15.5, -78);
  return m;
})());
// 光晕面片：高度 46 的平面，在 -78 深度处覆盖多少屏幕？
measure('08-moon-glow', (() => {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1,1),
    new THREE.MeshBasicMaterial({color:0x8899aa, transparent:true, opacity:0.6,
                                 depthTest:false, side:THREE.DoubleSide}));
  m.position.set(-14, 15.5, -78);
  m.scale.setScalar(46);
  return m;
})());

// ---------- 6. 单棵树：检查几何是否碎裂 ----------
{
  // 复刻 lit-mountain 的 buildOneTree（tube 模式）
  const positions=[], indices=[];
  const RINGS=5;
  const TP={height:7, trunkSeg:5, limbSeg:4, limbCount:4, minW:0.0075, maxDepth:8};
  const norm3=(v)=>{const l=Math.hypot(v[0],v[1],v[2])||1;return [v[0]/l,v[1]/l,v[2]/l];};
  function pushRing(cx,cy,cz,ax,ay,az,r){
    const b1=norm3([az,0,-ax]);
    const b2=norm3([ay*b1[2]-az*b1[1], az*b1[0]-ax*b1[2], ax*b1[1]-ay*b1[0]]);
    for(let k=0;k<RINGS;k++){
      const th=(k/RINGS)*Math.PI*2, c=Math.cos(th)*r, s=Math.sin(th)*r;
      positions.push(cx+b1[0]*c+b2[0]*s, cy+b1[1]*c+b2[1]*s, cz+b1[2]*c+b2[2]*s);
    }
  }
  function addTube(a,b,r0,r1){
    const base=positions.length/3;
    pushRing(a[0],a[1],a[2], b[0]-a[0],b[1]-a[1],b[2]-a[2], r0);
    pushRing(b[0],b[1],b[2], b[0]-a[0],b[1]-a[1],b[2]-a[2], r1);
    for(let k=0;k<RINGS;k++){
      const k2=(k+1)%RINGS;
      const A=base+k, B=base+k2, Cc=base+RINGS+k, D=base+RINGS+k2;
      indices.push(A,Cc,B, B,Cc,D);
    }
  }
  const H=7*0.9;
  let segCount=0;
  function branch(origin, dir, len, w, depth){
    if(depth>TP.maxDepth || w<TP.minW || len<0.02) return;
    let cur=origin.slice(), d=dir.slice();
    const segs = depth===0?TP.trunkSeg : depth<=2?TP.limbSeg : 2;
    for(let s=0;s<segs;s++){
      const nl=len/segs;
      d=norm3([d[0]+(Math.sin(w*137+len*91)) * 0.11,
               Math.max(0.06, d[1]+(Math.cos(w*71+depth)) * 0.07 + (depth>=3?0.02:0)),
               d[2]+(Math.sin(len*57+depth*13)) * 0.11]);
      const nxt=[cur[0]+d[0]*nl, cur[1]+d[1]*nl, cur[2]+d[2]*nl];
      addTube(cur, nxt, w, w*0.86); segCount++;
      cur=nxt;
    }
    const kids = depth===0?TP.limbCount : depth<=3?2 : 1;
    for(let k=0;k<kids;k++){
      const fan = depth===0?0.52 : depth<=3?0.62 : 0.86;
      const ang = k*2.4+depth;
      const nd=norm3([d[0]+Math.cos(ang)*fan, d[1]*0.55+0.3, d[2]+Math.sin(ang)*fan]);
      branch(cur, nd, len*0.56, w*0.46, depth+1);
    }
  }
  branch([0,0,-14],[0,1,0],H,H/10,0);
  const g=new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions,3));
  g.setIndex(indices); g.computeVertexNormals();
  out.notes.push(`tree: segments=${segCount} verts=${positions.length/3} tris=${indices.length/3}`);
  measure('09-tree-tube', new THREE.Mesh(g,
    new THREE.MeshBasicMaterial({color:0x0a0f13, side:THREE.DoubleSide})));
  // 换成从侧面看的 90° 偏移，检查是否只有特定角度正常
  const g2 = g.clone();
  const m2 = new THREE.Mesh(g2, new THREE.MeshBasicMaterial({color:0x334455}));
  m2.rotation.y = Math.PI/2; m2.position.set(0,0,-14);
  measure('10-tree-rot90', m2);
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
    threading.Timer(80, httpd.shutdown).start()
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
if d.get("fatal"):
    print("FATAL:", d["fatal"])
print("\n".join(d.get("notes", [])))
print(f"{'layer':<26}{'mean':>8}{'max':>7}{'lit%':>7}{'uniq':>6}{'center':>8}{'bottom':>8}")
for k, v in d.get("layers", {}).items():
    print(f"{k:<26}{v['mean']:>8}{v['max']:>7}{v['litPct']:>7}"
          f"{v['uniq']:>6}{v['centerMean']:>8}{v['bottomMean']:>8}")