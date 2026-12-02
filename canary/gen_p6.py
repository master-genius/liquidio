#!/usr/bin/env python3
"""生成 P6 探针页：WebGL 位移场折射（lensing）在 WebKitGTK 的可行性与帧成本。

要回答的问题（每条都要有读数，不能只说"看起来还行"）：
  Q1  WebGL 上下文能否在 WebKitGTK 创建（lensing 的前提）
  Q2  fragment shader 里能否按 SDF 位移场重采样纹理（真折射的核心）
  Q3  位移采样与「普通采样」的渲染成本差多少（帧时间 ms）
  Q4  多个 WebGL 上下文共存是否稳定（xterm 用 WebGL 渲染，将来要共存）
  Q5  readPixels 回读是否可行（判读用，顺带测同步阻塞代价）

做法：
  - 画一块圆角矩形玻璃，内部按 SDF 距离做法线方向的位移采样
  - 底图用程序生成的棋盘+渐变（有明确几何特征，位移/Lensing 一眼可辨）
  - 对照组：同一块玻璃，位移强度 = 0（只有 backdrop 采样，无折射）
  - 用 requestAnimationFrame 连续渲染 120 帧，取帧间隔中位数
"""
import os

HTML = r"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>P6-pending</title>
<style>
 body{margin:0;background:#0b0f15;color:#cde;font:13px monospace}
 #wrap{position:relative;width:900px;height:560px}
 canvas{display:block}
 #panel{position:absolute;left:10px;bottom:10px;background:#000a;padding:8px;white-space:pre}
</style></head><body>
<div id="wrap"><canvas id="cv" width="900" height="560"></canvas>
<div id="panel">running…</div></div>
<script>
const cv = document.getElementById("cv");
const panel = document.getElementById("panel");
const out = { ok: true, q: {}, notes: [] };

function finish(){
  panel.textContent = JSON.stringify(out.q, null, 1).slice(0, 900);
  fetch("/probe-result.json", { method: "POST", body: JSON.stringify(out) }).catch(()=>{});
  document.title = "P6-DONE";
}

// ---------- Q1: WebGL 上下文 ----------
const gl = cv.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true })
        || cv.getContext("webgl", { antialias: false, preserveDrawingBuffer: true });
if (!gl) {
  out.ok = false; out.q.error = "无法创建 WebGL 上下文";
  finish(); throw new Error("no webgl");
}
out.q.webglVersion = gl instanceof WebGL2RenderingContext ? 2 : 1;
const dbg = gl.getExtension("WEBGL_debug_renderer_info");
out.q.renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
out.q.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
out.q.floatLinear = !!gl.getExtension("OES_texture_float_linear");
out.q.maxVaryings = gl.getParameter(gl.MAX_VARYING_VECTORS);

// ---------- 着色器 ----------
const VS = `attribute vec2 aPos; varying vec2 vUv;
void main(){ vUv = aPos*0.5+0.5; gl_Position = vec4(aPos,0.,1.); }`;

// 底图：生成棋盘 + 径向渐变，特征明确，位移一眼可辨
const FS_BG = `precision highp float; varying vec2 vUv;
void main(){
  vec2 p = vUv * vec2(24.0, 15.0);
  float chk = mod(floor(p.x) + floor(p.y), 2.0);
  vec3 a = vec3(0.10,0.16,0.22), b = vec3(0.28,0.42,0.52);
  vec3 c = mix(a, b, chk);
  float d = length(vUv - vec2(0.5,0.45));
  c += vec3(0.25,0.35,0.45) * smoothstep(0.55, 0.0, d);
  gl_FragColor = vec4(c, 1.0);
}`;

// 玻璃：圆角矩形 SDF → 边缘沿法线位移采样底图（真 lensing）
const FS_GLASS = `precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2  uRes;      // canvas 尺寸
uniform vec4  uRect;     // 玻璃 x,y,w,h（像素）
uniform float uRadius;   // 圆角半径
uniform float uStrength; // 位移强度（0 = 对照组，无折射）
uniform float uAlpha;

float sdRoundBox(vec2 p, vec2 b, float r){
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main(){
  vec2 px = vUv * uRes;                       // 像素坐标
  vec2 c  = uRect.xy + uRect.zw * 0.5;
  vec2 hs = uRect.zw * 0.5;
  float d = sdRoundBox(px - c, hs, uRadius);  // <0 在内部

  // 边缘带（0..EDGE）内按距离做位移；中心位移 = 0（内容正常透过）
  const float EDGE = 46.0;
  float t = clamp(-d / EDGE, 0.0, 1.0);       // 0=边界, 1=中心
  float bend = pow(1.0 - t, 2.0);             // 边缘强、中心零

  // 法线：SDF 梯度
  vec2 e = vec2(1.0, 0.0);
  float dx = sdRoundBox(px - c + e.xy, hs, uRadius) - sdRoundBox(px - c - e.xy, hs, uRadius);
  float dy = sdRoundBox(px - c + e.yx, hs, uRadius) - sdRoundBox(px - c - e.yx, hs, uRadius);
  vec2 n = normalize(vec2(dx, dy) + 1e-6);

  // 沿法线位移采样（这就是 §1.2 的「按位移场重采样壁纸」）
  vec2 off = n * bend * uStrength;
  vec2 uv  = clamp((px + off) / uRes, 0.0, 1.0);
  vec3 col = texture2D(uTex, uv).rgb;

  // 玻璃自身：轻微提亮 + saturate 感
  col = mix(col, col * vec3(1.05, 1.10, 1.15), 0.5);

  float inside = smoothstep(0.0, 1.0, 1.0 - clamp(d / 1.5, 0.0, 1.0));
  gl_FragColor = vec4(col, uAlpha * step(d, 0.0));
}`;

function sh(type, src){
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
    throw new Error("shader: " + gl.getShaderInfoLog(s));
  return s;
}
function prog(vs, fs){
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS))
    throw new Error("link: " + gl.getProgramInfoLog(p));
  return p;
}

const pBg = prog(VS, FS_BG), pGlass = prog(VS, FS_GLASS);

// 全屏四边形
const buf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, buf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);

function bindQuad(p){
  const loc = gl.getAttribLocation(p, "aPos");
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
}

// 底图渲到 FBO 当纹理（模拟「壁纸是我们自己算出来的」）
const TEX_W = 900, TEX_H = 560;
const fb = gl.createFramebuffer(), tex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, tex);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, TEX_W, TEX_H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
out.q.fboOk = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

gl.viewport(0, 0, TEX_W, TEX_H);
gl.useProgram(pBg); bindQuad(pBg); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
out.q.bgRendered = !gl.getError();

// ---------- 渲染一帧（strength 可调）----------
const RECT = [260, 120, 380, 320];
function renderFrame(strength){
  gl.viewport(0, 0, cv.width, cv.height);
  gl.useProgram(pBg); bindQuad(pBg); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(pGlass);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.uniform1i(gl.getUniformLocation(pGlass, "uTex"), 0);
  gl.uniform2f(gl.getUniformLocation(pGlass, "uRes"), cv.width, cv.height);
  gl.uniform4f(gl.getUniformLocation(pGlass, "uRect"), ...RECT);
  gl.uniform1f(gl.getUniformLocation(pGlass, "uRadius"), 56);
  gl.uniform1f(gl.getUniformLocation(pGlass, "uStrength"), strength);
  gl.uniform1f(gl.getUniformLocation(pGlass, "uAlpha"), 0.92);
  bindQuad(pGlass);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

// ---------- Q3: 帧成本对比 ----------
function benchFrames(strength, frames){
  const dt = [];
  let last = performance.now(), n = 0;
  return new Promise(res => {
    function step(){
      const t0 = performance.now();
      renderFrame(strength);
      gl.finish();                       // 强制刷管线，测真实代价
      const t1 = performance.now();
      dt.push(t1 - t0);
      if (++n < frames) requestAnimationFrame(step);
      else { dt.sort((a,b)=>a-b); res(dt[dt.length>>1]); }
    }
    requestAnimationFrame(step);
  });
}

(async () => {
  try {
    // 预热
    for (let i = 0; i < 5; i++) renderFrame(0);

    out.q.msNoLens = +(await benchFrames(0, 120)).toFixed(2);    // 对照：无折射
    out.q.msLens   = +(await benchFrames(34, 120)).toFixed(2);   // 真折射：位移 34px

    // ---------- Q5: readPixels ----------
    const px = new Uint8Array(4);
    const t0 = performance.now();
    gl.readPixels(Math.round(RECT[0] + RECT[2]/2), Math.round(cv.height - (RECT[1] + RECT[3]/2)), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    out.q.readPixelsMs = +(performance.now() - t0).toFixed(2);
    out.q.readPixelsOk = (gl.getError() === 0);
    out.q.centerPixel = [px[0], px[1], px[2], px[3]];

    // ---------- Q4: 多上下文共存 ----------
    const others = [];
    for (let i = 0; i < 3; i++){
      const c = document.createElement("canvas"); c.width = 256; c.height = 256;
      const g = c.getContext("webgl");
      if (g) { g.clearColor(0.2, 0.3, 0.4, 1); g.clear(g.COLOR_BUFFER_BIT); others.push(!!g.getError() === false); }
      else others.push(false);
    }
    out.q.extraContexts = others.filter(Boolean).length;
    out.q.contextLost = gl.isContextLost();

    // 最终渲染一张可截图的画面（折射版）
    renderFrame(34);
    finish();
  } catch (e) {
    out.ok = false; out.q.error = e.message; out.q.stack = (e.stack||"").slice(0,400);
    finish();
  }
})();
</script></body></html>
"""

OUT = os.path.dirname(os.path.abspath(__file__))
p = os.path.join(OUT, "p6-lens.html")
with open(p, "w", encoding="utf-8") as f:
    f.write(HTML)
print(f"written: {p} ({len(HTML)} bytes)")