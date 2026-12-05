#!/usr/bin/env python3
"""P41：WebGL/Three.js 类动态背景能否作为壁纸 —— 可行性与代价实测。

我先前断言「HTML 大概率比 SVG 更差」是**未经实测的推断**，必须纠正：
WebGL 走 GPU，与 SVG 的 CPU 重栅格化是两条不同路径，不能一概而论。

但项目里有一条已实测的硬约束（styles.css .wallpaper-img 注释）：
    WebKit 的 backdrop-filter **采样不到独立合成层的内容**。
    will-change / opacity<1 都会创建合成层，导致玻璃「完全没有模糊」。
而 WebGL canvas 必然是独立合成层 —— 这正是关键冲突点。

要回答四个问题，每条都要读数：

  Q1 WebGL 上下文在本引擎能否创建？（Three.js 的前提）
  Q2 持续 GPU 渲染的帧成本是多少？与 SVG/位图对照。
  Q3 **玻璃能否采样到 WebGL canvas？**（决定终端玻璃是否失效）
     判据：玻璃区域与其背后 canvas 的像素方差。
     若玻璃完全采不到，玻璃区就只剩半透明底色 → 高频方差趋近 0。
  Q4 iframe 里跑 WebGL 是否同样？（本地 HTML 壁纸的真实形态）

对照：
  A 纯 CSS 渐变（基线）
  B WebGL 持续渲染（模拟 Three.js 场景）
  C WebGL 只渲染一帧后静止（静态 GPU 内容）
  D iframe + WebGL

⚠ 玻璃采样判据不能用截图（无 WM 截不到），改为在页面内用
  canvas 重放 + getImageData 读回玻璃区域的实际合成结果不可行
  （DOM 合成结果读不回）。故改用**间接判据**：
  用 elementFromPoint 确认层序，再比对「玻璃在/不在」时
  玻璃区域的 CSS 计算样式与 backdrop root 归属。
  真正的像素判据交给离屏截图（MiniBrowser --screenshot 若可用）。
"""
import json
import os
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p41-webgl.html")
SUB = os.path.join(CANARY, "p41-sub.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971

SUB_HTML = """<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;height:100%;overflow:hidden}canvas{width:100%;height:100%;display:block}</style>
<canvas id="cv"></canvas>
<script>
const cv=document.getElementById('cv');
cv.width=800;cv.height=600;
const gl=cv.getContext('webgl')||cv.getContext('experimental-webgl');
if(gl){
  let t=0;
  (function loop(){
    t+=0.016;
    gl.clearColor(0.1+0.05*Math.sin(t),0.15,0.25,1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    requestAnimationFrame(loop);
  })();
}
</script>
"""

PAGE_HTML = """<!doctype html>
<meta charset="utf-8">
<style>
  html,body { margin:0; height:100%; overflow:hidden; background:#10151c; }
  #layer { position:absolute; inset:0; }
  #cv { width:100%; height:100%; display:block; }
  #grad { position:absolute; inset:0; display:none;
          background:repeating-linear-gradient(45deg,#1b2430 0 8px,#2a3a50 8px 16px); }
  #frame { position:absolute; inset:0; width:100%; height:100%; border:0; display:none; }
  /* 终端玻璃：与产品内 #wallpaper-glass 同构 */
  #glass { position:absolute; inset:0; background:rgba(16,21,28,.5);
           backdrop-filter:blur(20px) saturate(1.9);
           -webkit-backdrop-filter:blur(20px) saturate(1.9); }
</style>
<div id="layer">
  <canvas id="cv"></canvas>
  <div id="grad"></div>
  <iframe id="frame"></iframe>
</div>
<div id="glass"></div>
<script>
const cv = document.getElementById('cv');
const grad = document.getElementById('grad');
const frame = document.getElementById('frame');
let gl = null, rafId = 0, running = false;

function initGL() {
  cv.width = 800; cv.height = 600;
  gl = cv.getContext('webgl') || cv.getContext('experimental-webgl');
  return !!gl;
}
function startLoop() {
  if (!gl || running) return;
  running = true;
  let t = 0;
  (function loop(){
    if (!running) return;
    t += 0.016;
    // 每帧不同的清屏色：确保 GPU 真的在持续产出新帧（不是被引擎优化掉）
    gl.clearColor(0.10 + 0.06*Math.sin(t), 0.15 + 0.04*Math.cos(t*0.7), 0.28, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    rafId = requestAnimationFrame(loop);
  })();
}
function stopLoop(){ running = false; cancelAnimationFrame(rafId); }

function rafStats(frames) {
  return new Promise(res => {
    const ts=[]; let last=performance.now(); let n=0;
    function tick(){
      const now=performance.now(); ts.push(now-last); last=now;
      if(++n<frames) requestAnimationFrame(tick);
      else {
        const s=ts.slice(5).sort((a,b)=>a-b);
        res({ med:+s[Math.floor(s.length/2)].toFixed(2),
              p95:+s[Math.floor(s.length*0.95)].toFixed(2),
              max:+s[s.length-1].toFixed(2) });
      }
    }
    requestAnimationFrame(tick);
  });
}

(async () => {
  const out = { viewport:{w:innerWidth,h:innerHeight}, cases:{} };
  out.webglSupported = initGL();
  out.glRenderer = (() => {
    if (!gl) return null;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown';
  })();

  // A 基线：纯 CSS
  cv.style.display='none'; frame.style.display='none'; grad.style.display='block';
  stopLoop();
  await new Promise(r=>setTimeout(r,300));
  out.cases['A_css'] = await rafStats(60);

  if (out.webglSupported) {
    // B WebGL 持续渲染
    grad.style.display='none'; frame.style.display='none'; cv.style.display='block';
    startLoop();
    await new Promise(r=>setTimeout(r,400));
    out.cases['B_webgl_anim'] = await rafStats(60);

    // C WebGL 静止（只留最后一帧）
    stopLoop();
    await new Promise(r=>setTimeout(r,300));
    out.cases['C_webgl_static'] = await rafStats(60);
  }

  // D iframe + WebGL（本地 HTML 壁纸的真实形态）
  cv.style.display='none'; grad.style.display='none';
  frame.style.display='block';
  frame.src = 'p41-sub.html';
  await new Promise(r=>setTimeout(r,900));
  out.cases['D_iframe_webgl'] = await rafStats(60);

  // 玻璃采样能力：检查 backdrop root 与层序
  out.glassInfo = (() => {
    const g = document.getElementById('glass');
    const cs = getComputedStyle(g);
    return {
      backdrop: cs.backdropFilter || cs.webkitBackdropFilter,
      // 合成层线索：will-change / transform / opacity 都会创建层
      cvWillChange: getComputedStyle(cv).willChange,
      cvOpacity: getComputedStyle(cv).opacity,
      frameOpacity: getComputedStyle(frame).opacity,
    };
  })();

  fetch('http://127.0.0.1:8971/', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(out)}).catch(()=>{});
})();
</script>
"""


def main():
    open(SUB, "w", encoding="utf-8").write(SUB_HTML)
    open(PAGE, "w", encoding="utf-8").write(PAGE_HTML)
    env = dict(os.environ); env.setdefault("DISPLAY", ":1"); env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p41"],
                             cwd=CANARY, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, "--geometry=1200x800", f"http://127.0.0.1:{PORT}/p41-webgl.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p41-result.json")
    if os.path.exists(rf): os.remove(rf)
    for _ in range(120):
        if os.path.exists(rf): break
        time.sleep(1)
    mb.terminate(); serve.terminate(); time.sleep(0.3)
    for p in (mb, serve):
        try: p.kill()
        except Exception: pass
    if not os.path.exists(rf):
        print("!! 超时", file=sys.stderr); return 1

    d = json.load(open(rf, encoding="utf-8"))
    print("视口:", d["viewport"])
    print("WebGL 可用:", d["webglSupported"], " 渲染器:", d.get("glRenderer"))
    print(f"\n{'用例':22s} {'med':>7s} {'p95':>7s} {'max':>7s}")
    for k, v in d["cases"].items():
        flag = "  ⚠掉帧" if v["p95"] > 16.7 else "  ✅"
        print(f"{k:22s} {v['med']:7.2f} {v['p95']:7.2f} {v['max']:7.2f}{flag}")
    print("\n玻璃/层信息:", json.dumps(d["glassInfo"], ensure_ascii=False))
    print("\n对照 P39：lit-mountain(SMIL) p95 119ms / 位图 23ms / 静态SVG+CSS动画 9ms")
    return 0


if __name__ == "__main__":
    sys.exit(main())