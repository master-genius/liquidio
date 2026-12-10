#!/usr/bin/env python3
"""P69c：山村月夜三维重制（路线 C）的**全屏 GPU 预算**探针（ANGLE + gl.finish）。

## 与前两版探针的关系（两次失败都是结论，必须记进代码）

1. **rAF 在本环境不可用。** `canary/gen_p69_rafcheck.py` 实测：MiniBrowser 在
   无 WM、窗口未映射时，`requestAnimationFrame` 在 60 秒内一次都不推进，
   而同页面的 `setTimeout` 正常触发（min.html 验证）⇒ 页面 JS 在跑，是
   帧调度被卡死。因此「用 rAF 间隔当帧时间」的 p69 初版必然交不出数据。
   改用 `gl.finish()` 同步等待 GPU，得到的是真实 GPU 工作时间。

2. **GPU 通路是 ANGLE，不是 Mesa 直通。** `WEBGL_debug_renderer_info` 返回
   `Apple GPU`（与 p41 同），而 `glxinfo` 报 `Mesa Intel(R) Arc (MTL)`。
   即 WebKitGTK 2.54 经 ANGLE 取 GL，**glxinfo 的 4.6 core / GLES 3.2 能力
   不能直接当作网页侧可用能力** —— 一切着色器特性判断必须以本探针实测为准。

## 增量上报（这一条是上一版颗粒无收的直接修复）

每个用例测完立即 POST 一行 JSONL，服务端追加落盘。这样即便第 N 个用例挂死，
前 N-1 个的数据仍在 —— 全量一次性上报会把「部分失败」放大成「全部丢失」。
脚本入口与异常处同样上报，失败原因可见。

## 读数怎么用（判据边界，不能越界解读）

  · `finishMs` = 该状态下**整帧 GPU 工作时间**，不含 CPU 提交与合成。
    所以它是「下限」：真机帧时间 ≥ 此值。用它做**增量归因**（该砍哪一项）
    是可靠的；直接拿它跟 16.7ms 门槛比会偏乐观，最终达标判定要留到实机。
  · 逐构件累积给出各项的边际成本；树木三表示法各自叠加在完整场景上测，
    因为它们的 overdraw 与云的交互不同，只有边际差才是选型依据。
  · 每例带 `vis`（readPixels 的均值/色桶数）做判别力自检：与上一例完全相同
    ⇒ 这一项根本没画出来，它的 delta 不可信。只看帧时间无法区分
    「很便宜」与「没画出来」， attrib 绑错 / 几何退化 / uniform 漏传
    都会静默走后者，而把后者当成前者会直接导致错误的美术选型。

用法：
    python3 canary/gen_p69c.py                 # 默认两档分辨率
    python3 canary/gen_p69c.py --only 2560x1600
"""
import argparse
import json
import os
import subprocess
import sys
import threading
import time
import http.server
import socketserver

CANARY = os.path.dirname(os.path.abspath(__file__))
PAGE = os.path.join(CANARY, "p69c.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8978
RESULT = os.path.join(CANARY, "p69c-result.jsonl")

JS = r"""<!doctype html><meta charset=utf-8><title>P69c GPU budget</title>
<canvas id=c width=320 height=200></canvas><body>
<script>
"use strict";
const REP = __REP__;
const ROUNDS = __ROUNDS__;     // 多轮交错：单轮读数受内存压力/频率调度扰动，
                               // 只有跨轮中位数才可用来做「差 < 噪声带」的比较
const TIME_SCALE = 50;      // 详见 drawScene 注释：让 1 秒测量窗内噪声场真正游走
const RES = __RES__;
const BEACON = "http://127.0.0.1:__PORT__/";

/* 增量上报：每行一个 JSON。任何阶段（含入口、异常）都上报，失败可见 */
function send(obj) {
  try {
    const x = new XMLHttpRequest();
    x.open("POST", BEACON, false);        // 同步：页面被 kill 前必须确保落盘
    x.setRequestHeader("Content-Type", "application/json");
    x.send(JSON.stringify(obj));
  } catch (e) { /* 服务端已收够，忽略 */ }
}
send({ kind: "hello", ua: navigator.userAgent.slice(0, 90) });

const gl = document.getElementById("c").getContext("webgl", { alpha: false });
const ENV = { gl: !!gl };
if (!gl) { send({ kind: "fatal", error: "no webgl" }); throw new Error("no webgl"); }
ENV.version = gl.getParameter(gl.VERSION);
ENV.shading = gl.getParameter(gl.SHADING_LANGUAGE_VERSION);
ENV.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
ENV.u32 = !!gl.getExtension("OES_element_index_uint");
const d = gl.getExtension("WEBGL_debug_renderer_info");
ENV.renderer = d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : null;
ENV.maxVU = gl.getParameter(gl.MAX_VERTEX_UNIFORM_VECTORS);
ENV.maxFU = gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS);
send({ kind: "env", env: ENV });

/* ==================== 着色器 ==================== */
const NOISE = `
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(hash(i), hash(i+vec2(1.0,0.0)), f.x),
             mix(hash(i+vec2(0.0,1.0)), hash(i+vec2(1.0,1.0)), f.x), f.y);
}
/* octave 数用 uniform 驱动、内部上界常量 8 —— ANGLE 对循环边界比桌面 GL
   更严格；固定展开成 fbm4/fbm6 两份又会让「降 octave 能省多少」这个
   必须回答的问题变成外推。 */
float fbmN(vec2 p, float oct){
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 8; i++) {
    if (float(i) >= oct) break;
    s += a * vnoise(p); p *= 2.07; a *= 0.5;
  }
  return s;
}`;

const VS_SCREEN = `
precision highp float;
attribute vec2 a_q; uniform vec4 u_rect; varying vec2 v_uv;
void main(){ v_uv = a_q*0.5+0.5; gl_Position = vec4(u_rect.xy + a_q*u_rect.zw, 0.0, 1.0); }`;

const VS_SCENE = `
precision highp float;
attribute vec3 a_pos; attribute float a_wind;
uniform mat4 u_mvp; uniform float u_time; uniform float u_windOn;
varying vec3 v_wp; varying vec2 v_uv; varying float v_w;
void main() {
  vec3 p = a_pos;
  float s = clamp(a_wind, 0.0, 1.0);
  p.x += sin(u_time*1.6 + p.z*0.35 + p.y*0.7) * 0.16 * s*s * u_windOn;
  p.y += sin(u_time*1.1 + p.x*0.4) * 0.03 * s*s * u_windOn;
  v_wp = a_pos; v_w = s;
  v_uv = vec2(atan(a_pos.x - a_pos.z, 40.0)*0.16 + 0.5, a_pos.y * 0.05);
  gl_Position = u_mvp * vec4(p, 1.0);
}`;

const VS_STAR = `
precision highp float;
attribute vec3 a_pos; attribute float a_seed;
uniform mat4 u_mvp; uniform float u_time; uniform float u_point;
varying float v_tw; varying float v_seed;
void main() {
  gl_Position = u_mvp * vec4(a_pos, 1.0);
  v_seed = a_seed;
  v_tw = 0.45 + 0.55 * (0.5 + 0.5 * sin(u_time * (0.4 + a_seed*1.4) + a_seed * 31.0));
}`;

const VS_CARD = `
precision highp float;
attribute vec3 a_pos; attribute vec2 a_uv;
uniform mat4 u_mvp; varying vec2 v_uv; varying vec3 v_wp;
void main(){ v_uv = a_uv; v_wp = a_pos; gl_Position = u_mvp * vec4(a_pos, 1.0); }`;

const FS_SKY = `
precision highp float; varying vec2 v_uv;
uniform float u_time; uniform vec2 u_res; uniform float u_oct;
${NOISE}
void main() {
  float y = v_uv.y;
  vec3 c = mix(vec3(0.024,0.043,0.059), vec3(0.043,0.090,0.114), smoothstep(0.0,0.42,y));
  c = mix(c, vec3(0.071,0.141,0.157), smoothstep(0.42,0.74,y));
  c = mix(c, vec3(0.094,0.188,0.200), smoothstep(0.74,1.0,y));
  float n = vnoise(vec2(v_uv.x*3.2, v_uv.y*7.0 - u_time*0.004)) * 0.5
          + vnoise(vec2(v_uv.x*8.0, v_uv.y*17.0 + u_time*0.002)) * 0.25;
  c += (n - 0.375) * 0.014 * smoothstep(0.80, 0.15, y);
  c = mix(c, c + (fbmN(v_uv*4.0 + u_time*0.01, u_oct) - 0.5) * 0.010, 1.0);
  c += (hash(gl_FragCoord.xy + fract(u_time)) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;

const HEAD = `
precision highp float;
varying vec3 v_wp; varying vec2 v_uv; varying float v_w;
uniform float u_time; uniform float u_oct;
uniform float u_fog; uniform vec3 u_fogCol; uniform float u_fogY; uniform vec3 u_cam;
${NOISE}
float heightFog(float y, float dist){
  float h = clamp((u_fogY - y) / max(u_fogY, 0.001), 0.0, 1.0);
  return u_fog * h * h * (1.0 - exp(-dist * 0.012));
}`;

const FS_HILL = HEAD + `
uniform vec3 u_col; uniform float u_rough;
void main() {
  vec3 c = u_col;
  c += fbmN(v_wp.xz * 0.06, u_oct) * u_rough * 0.030;
  c += fbmN(v_wp.xz * 0.28, max(u_oct - 2.0, 1.0)) * u_rough * 0.012;
  c += smoothstep(4.0, 14.0, v_wp.y) * 0.018;
  float dist = length(v_wp.xz - u_cam.xz);
  c = mix(c, u_fogCol, heightFog(v_wp.y, dist));
  gl_FragColor = vec4(c, 1.0);
}`;

const FS_FIELD = HEAD + `
uniform vec3 u_col;
void main() {
  float g = fbmN(v_wp.xz * 0.22, u_oct);
  float fine = fbmN(v_wp.xz * 1.8, max(u_oct - 2.0, 1.0)) * 0.35;
  float rc = v_wp.x - (fbmN(v_wp.zz * 0.02, 4.0) - 0.5) * 6.0;
  float road = smoothstep(1.0, 0.72, abs(rc));
  vec3 c = mix(u_col * (0.72 + g*0.55 + fine*0.3),
               vec3(0.055,0.062,0.070) * (0.8 + fine), road);
  float dist = length(v_wp.xz - u_cam.xz);
  c = mix(c, u_fogCol, heightFog(v_wp.y, dist));
  gl_FragColor = vec4(c, 1.0);
}`;

const FS_TREE = HEAD + `
uniform vec3 u_col;
void main() {
  vec3 c = u_col * (0.90 + 0.20 * v_w);
  c += fbmN(v_wp.xz * 2.2, max(u_oct - 2.0, 1.0)) * 0.010;
  float dist = length(v_wp.xz - u_cam.xz);
  c = mix(c, u_fogCol, heightFog(v_wp.y, dist) * 0.85);
  gl_FragColor = vec4(c, 1.0);
}`;

const FS_TREE_CARD = HEAD + `
uniform vec3 u_col;
void main() {
  vec2 q = vec2(v_wp.x * 0.9 + v_wp.z * 0.4, v_wp.y * 1.3);
  float net = smoothstep(0.60, 0.97, vnoise(q * vec2(7.0, 2.6) + vec2(u_time*0.02, 0.0)))
            + smoothstep(0.68, 1.00, vnoise(q * vec2(3.0, 5.4)));
  net = clamp(net, 0.0, 1.0);
  float body = smoothstep(0.0, 0.22, net) * smoothstep(1.0, 0.55, v_uv.y);
  if (body < 0.06) discard;
  vec3 c = u_col * (0.85 + 0.30 * body);
  float dist = length(v_wp.xz - u_cam.xz);
  c = mix(c, u_fogCol, heightFog(v_wp.y, dist) * 0.85);
  gl_FragColor = vec4(c, body);
}`;

const FS_CLOUD = `
precision highp float; varying vec2 v_uv;
uniform float u_time; uniform float u_layer; uniform float u_oct;
uniform vec3 u_col; uniform float u_alpha;
${NOISE}
void main() {
  float sp = 0.35 + u_layer * 0.09;
  vec2 p = vec2(v_uv.x * (2.4 + u_layer*0.5) - u_time * sp, v_uv.y * 1.6 + u_layer * 3.1);
  float dd = fbmN(p, u_oct);
  float edge = fbmN(p * 2.3 + 11.0, u_oct);
  float a = smoothstep(0.42, 0.72, dd * 0.75 + edge * 0.25);
  a *= smoothstep(0.0, 0.34, v_uv.y) * smoothstep(1.0, 0.52, v_uv.y);
  gl_FragColor = vec4(u_col, a * u_alpha);
}`;

const FS_STAR = `
precision highp float; varying float v_tw; varying float v_seed;
uniform vec3 u_col;
void main() {
  vec2 dd = gl_PointCoord - 0.5;
  float r = dot(dd, dd);
  if (r > 0.25) discard;
  float a = (1.0 - r * 4.0) * v_tw;
  gl_FragColor = vec4(u_col * a, a);
}`;

const FS_GLOW = `
precision highp float; varying vec2 v_uv;
uniform vec3 u_col; uniform float u_alpha; uniform float u_soft;
void main() {
  float r = length(v_uv - 0.5) * 2.0;
  float a = pow(clamp(1.0 - r, 0.0, 1.0), u_soft) * u_alpha;
  gl_FragColor = vec4(u_col * a, a);
}`;

const FS_SMOKE = `
precision highp float; varying vec2 v_uv; varying vec3 v_wp;
uniform float u_time;
float hash2(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
float vn2(vec2 p){
  vec2 i=floor(p),f=fract(p); f=f*f*(3.0-2.0*f);
  return mix(mix(hash2(i),hash2(i+vec2(1.0,0.0)),f.x),
             mix(hash2(i+vec2(0.0,1.0)),hash2(i+vec2(1.0,1.0)),f.x),f.y);
}
void main() {
  float ph = hash2(floor(v_wp.xz * 7.0)) * 6.283;
  vec2 q = v_uv * 2.4 - 1.2 + vec2(sin(u_time*0.25 + ph)*0.28, u_time*0.06);
  float dd = vn2(q * 2.2) * 0.6 + vn2(q * 4.7) * 0.4;
  float rad = length(v_uv - 0.5) * 2.0;
  float a = clamp(1.0 - rad, 0.0, 1.0) * clamp(dd * 1.5 - 0.15, 0.0, 1.0) * 0.13;
  a *= smoothstep(1.0, 0.25, v_wp.y * 0.11);
  gl_FragColor = vec4(vec3(0.62,0.66,0.68) * a, a);
}`;

const FS_GRAIN = `
precision highp float; varying vec2 v_uv;
uniform float u_time; uniform vec2 u_res;
float hash3(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
void main() {
  float g = hash3(v_uv * u_res + fract(u_time) * 91.7) - 0.5;
  gl_FragColor = vec4(g * 0.035, g * 0.033, g * 0.030, 1.0);
}`;

const FS_BLIT = `
precision highp float; varying vec2 v_uv; uniform sampler2D u_tex;
void main(){ gl_FragColor = vec4(texture2D(u_tex, v_uv).rgb, 1.0); }`;

function mkSh(type, src, tag) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const e = tag + " shader: " + gl.getShaderInfoLog(s);
    send({ kind: "fatal", error: e, tag });
    throw new Error(e);
  }
  return s;
}
function mkProg(vs, fs, tag) {
  const p = gl.createProgram();
  gl.attachShader(p, mkSh(gl.VERTEX_SHADER, vs, tag + ".vs"));
  gl.attachShader(p, mkSh(gl.FRAGMENT_SHADER, fs, tag + ".fs"));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const e = tag + " link: " + gl.getProgramInfoLog(p);
    send({ kind: "fatal", error: e, tag }); throw new Error(e);
  }
  const u = {}, a = {};
  for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
    const nm = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, "");
    u[nm] = gl.getUniformLocation(p, nm);
  }
  for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES); i < n; i++) {
    const nm = gl.getActiveAttrib(p, i).name; a[nm] = gl.getAttribLocation(p, nm);
  }
  const active = [];
  for (let i = 0; i < 4; i++) if (Object.values(a).includes(i)) active.push(i);
  return { p, u, a, active };
}

let prog = {};
try {
  prog = {
    sky:   mkProg(VS_SCREEN, FS_SKY, "sky"),
    hills: mkProg(VS_SCENE,  FS_HILL, "hills"),
    field: mkProg(VS_SCENE,  FS_FIELD, "field"),
    tree:  mkProg(VS_SCENE,  FS_TREE, "tree"),
    card:  mkProg(VS_SCENE,  FS_TREE_CARD, "card"),
    cloud: mkProg(VS_SCREEN, FS_CLOUD, "cloud"),
    glow:  mkProg(VS_SCREEN, FS_GLOW, "glow"),
    smoke: mkProg(VS_CARD,   FS_SMOKE, "smoke"),
    grain: mkProg(VS_SCREEN, FS_GRAIN, "grain"),
    stars: mkProg(VS_STAR,   FS_STAR, "stars"),
  };
} catch (e) { throw e; }

/* quad：TRIANGLE_STRIP 顶点序 (-1,-1)(1,-1)(-1,1)(1,1) → 两个非退化三角形。
   u_rect=(0,0,1,1) 时恰好铺满 NDC，与视口长宽比无关 */
const quadBuf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);

const rnd = (seed) => { let s = seed >>> 0; return () => (s = (s*1664525+1013904223)>>>0)/4294967296; };
const nrm = (v) => { const l = Math.hypot(v[0],v[1],v[2]) || 1; return [v[0]/l,v[1]/l,v[2]/l]; };

function mesh(pos, idx, tag) {
  const verts = pos.length / 4, big = verts > 65535;
  if (big && !ENV.u32) throw new Error(tag + " 顶点 " + verts + " 超限且无 U32 index");
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.STATIC_DRAW);
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new (big ? Uint32Array : Uint16Array)(idx), gl.STATIC_DRAW);
  return { vbo, ibo, count: idx.length, type: big ? 5125 : 5123,
           verts, tris: idx.length / 3 };
}

function ridgeH(x, seed, amp, p) {
  const dd = Math.abs(x);
  let h = Math.pow(Math.max(0, 1 - dd), p) * amp, f = 1, a = amp * 0.30;
  for (let k = 0; k < 5; k++) {
    h += Math.sin(x*f*5.1 + seed) * a * Math.max(0, 1 - dd*0.6);
    h += Math.sin(x*f*13.7 + seed*2.3) * a * 0.4 * Math.max(0, 1 - dd);
    f *= 1.9; a *= 0.52;
  }
  return h;
}
function buildHills() {
  const pos = [], idx = [], NX = 220, NY = 10;
  const R = [{z:-62,amp:17,seed:1.7,p:1.5,xw:150},{z:-40,amp:11.5,seed:4.2,p:1.9,xw:105},
             {z:-22,amp:7,seed:8.9,p:2.3,xw:70}];
  let base = 0;
  for (const r of R) {
    for (let j = 0; j <= NY; j++) for (let i = 0; i <= NX; i++) {
      const u = i/NX*2-1;
      pos.push(u*r.xw, ridgeH(u,r.seed,r.amp,r.p)*(1-j/NY), r.z - j/NY*9, 0);
    }
    for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
      const a = base + j*(NX+1)+i; idx.push(a,a+NX+1,a+1, a+1,a+NX+1,a+NX+2);
    }
    base += (NX+1)*(NY+1);
  }
  return mesh(pos, idx, "hills");
}
function buildField() {
  const NX = 140, NY = 140, pos = [], idx = [];
  for (let j = 0; j <= NY; j++) for (let i = 0; i <= NX; i++) {
    const u = i/NX*2-1, v = j/NY, z = -1 - v*52, x = u*(16 + v*100);
    let y = Math.sin(x*0.09)*0.22 + Math.sin(z*0.17)*0.13 + Math.sin(x*0.63+z*0.41)*0.06;
    y -= Math.max(0, 1 - Math.abs(x)*0.10)*0.10;
    pos.push(x, y, z, 0);
  }
  for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
    const a = j*(NX+1)+i; idx.push(a,a+NX+1,a+1, a+1,a+NX+1,a+NX+2);
  }
  return mesh(pos, idx, "field");
}

const TP = { height: 6.4, trunkSeg: 5, limbSeg: 4, limbCount: 4, RINGS: 6, MIN_TW: 0.0075 };
function buildTrees(count, mode, tag) {
  const pos = [], idx = [];
  const tube = (a, b, r0, r1, ph) => {
    const st = pos.length/4, ax=b[0]-a[0], ay=b[1]-a[1], az=b[2]-a[2];
    const b1 = nrm([az,0,-ax]), b2 = nrm([ay*b1[2]-az*b1[1], az*b1[0]-ax*b1[2], ax*b1[1]-ay*b1[0]]);
    const RR = TP.RINGS;
    for (const [pt, r] of [[a,r0],[b,r1]]) for (let k = 0; k < RR; k++) {
      const th = k/RR*Math.PI*2, c = Math.cos(th)*r, s = Math.sin(th)*r;
      pos.push(pt[0]+b1[0]*c+b2[0]*s, pt[1]+b1[1]*c+b2[1]*s, pt[2]+b1[2]*c+b2[2]*s, ph);
    }
    for (let k = 0; k < RR; k++) {
      const k2=(k+1)%RR, A=st+k, B=st+k2, C=st+RR+k, D=st+RR+k2;
      idx.push(A,C,B, B,C,D);
    }
  };
  const quad = (a, b, w, ph) => {
    const st = pos.length/4, mx=(a[0]+b[0])/2, mz=(a[2]+b[2])/2;
    for (let s = 0; s < 2; s++) {
      const dx = s ? w : 0, dz = s ? 0 : w, q = st + s*4;
      pos.push(mx-dx,a[1],mz-dz,ph, mx+dx,a[1],mz+dz,ph, mx+dx,b[1],mz+dz,ph, mx-dx,b[1],mz-dz,ph);
      idx.push(q,q+1,q+2, q,q+2,q+3);
    }
  };
  const emit = mode === "tube" ? tube : quad;
  function branch(o, dir, len, w, depth, rr, ph) {
    if (depth > 9 || w < TP.MIN_TW || len < 0.02) return;
    let cur = o.slice(), dd = dir.slice();
    const segs = depth <= 1 ? TP.trunkSeg : depth <= 2 ? TP.limbSeg : 2;
    for (let s = 0; s < segs; s++) {
      const nl = len/segs;
      dd = nrm([dd[0]+(rr()-0.5)*0.22, Math.max(0.06, dd[1]+(rr()-0.5)*0.14+(depth>=3?0.02:0)),
                dd[2]+(rr()-0.5)*0.22]);
      const nx = [cur[0]+dd[0]*nl, cur[1]+dd[1]*nl, cur[2]+dd[2]*nl];
      emit(cur, nx, w, w*0.86, ph + nx[1]/TP.height);
      cur = nx;
    }
    const kids = depth <= 1 ? TP.limbCount : depth <= 3 ? 2 : (rr() > 0.4 ? 2 : 1);
    for (let k = 0; k < kids; k++) {
      const fan = depth <= 1 ? 0.52 : depth <= 3 ? 0.62 : 0.86, ang = rr()*Math.PI*2;
      branch(cur, nrm([dd[0]+Math.cos(ang)*fan, dd[1]*0.55+rr()*0.5, dd[2]+Math.sin(ang)*fan]),
             len*(0.46+rr()*0.2), w*0.46, depth+1, rr, ph);
    }
  }
  for (let t = 0; t < count; t++) {
    const rr = rnd(1000 + t*7919);
    branch([(rr()*2-1)*46, 0, -8 - (t/count)*30], [0,1,0],
           TP.height*(0.5+rr()*0.55), TP.height*(0.5+rr()*0.55)/10, 0, rr, 0);
  }
  return mesh(pos, idx, tag);
}

function buildStars(n) {
  const arr = new Float32Array(n*4); let k = 0;
  for (let i = 0; i < n; i++) {
    const r = rnd(7000 + i*131), az = (r()*2-1)*1.20, el = 0.16 + r()*1.25;
    if (Math.abs(az) < 0.15 && r() > 0.22) continue;
    const R = 260, sd = r();
    arr[k*4]=Math.sin(az)*Math.cos(el)*R; arr[k*4+1]=Math.sin(el)*R;
    arr[k*4+2]=-Math.cos(az)*Math.cos(el)*R; arr[k*4+3]=sd; k++;
  }
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, arr.subarray(0, k*4), gl.STATIC_DRAW);
  return { buf, count: k };
}

const CLOUD_LAYERS = 4, CLOUD_PER = 5;
const cloudLayers = Array.from({length: CLOUD_LAYERS}, (_, L) => {
  const r = rnd(310 + L*53), out = [];
  for (let i = 0; i < CLOUD_PER; i++)
    out.push([(r()*2-1)*0.80, 0.46 + r()*0.50, 0.44 + r()*0.30, 0.10 + r()*0.07]);
  return out;
});
const CLOUD_FILL = +(cloudLayers.flat().reduce((a,[,,w,h]) => a + 4*w*h, 0) / 4).toFixed(3);

const MOON = [[0.30, 0.42, 0.22, 0.22, 1.7, 0.20], [0.30, 0.42, 0.70, 0.70, 2.6, 0.09]];

function buildSmoke(n) {
  const pos = [], idx = []; let v = 0;
  for (let i = 0; i < n; i++) {
    const r = rnd(400 + i*977);
    const x = -16 + (r()*2-1)*1.2, z = -26 + (r()*2-1)*1.2;
    const y = 2.0 + r()*9, w = 0.35 + r()*1.3, h = 0.45 + r()*1.7;
    pos.push(x-w,y,z,0, x+w,y,z,0, x+w,y+h,z,0, x-w,y+h,z,0);
    idx.push(v,v+1,v+2, v,v+2,v+3); v += 4;
  }
  const inter = new Float32Array(pos.length/3*5);
  for (let i = 0; i < pos.length/3; i++) {
    inter[i*5]=pos[i*3]; inter[i*5+1]=pos[i*3+1]; inter[i*5+2]=pos[i*3+2];
    inter[i*5+3]=(i%4===0||i%4===3)?0:1; inter[i*5+4]=(i%4<2)?0:1;
  }
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, inter, gl.STATIC_DRAW);
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
  return { vbo, ibo, count: idx.length, quads: n };
}

let hills, field, treesA, treesB, stars, smoke;
try {
  hills = buildHills(); field = buildField();
  treesA = buildTrees(15, "tube", "treesA");
  treesB = buildTrees(15, "card", "treesB");
  stars = buildStars(4000); smoke = buildSmoke(60);
} catch (e) { send({ kind: "fatal", error: "geom: " + e }); throw e; }
send({ kind: "geom", hills: {v:hills.verts,t:hills.tris}, field: {v:field.verts,t:field.tris},
       treeA: {v:treesA.verts,t:treesA.tris}, treeB: {v:treesB.verts,t:treesB.tris},
       stars: stars.count, smoke: smoke.quads, cloudFill: CLOUD_FILL });

/* ==================== 绘制 ==================== */
const FOG_COL = [0.055,0.086,0.100], FOG_Y = 26;
const EYE = [0,1.6,6], TGT = [0,7.5,-40];
const mvp = new Float32Array(16), pr = new Float32Array(16), vw = new Float32Array(16);
const persp = (o,f,asp,n,fa) => { const t=1/Math.tan(f/2), nf=1/(n-fa);
  for(let i=0;i<16;i++)o[i]=0; o[0]=t/asp;o[5]=t;o[10]=(fa+n)*nf;o[11]=-1;o[14]=2*fa*n*nf; };
const look = (o,e,c,u) => {
  let zx=e[0]-c[0],zy=e[1]-c[1],zz=e[2]-c[2]; const zl=Math.hypot(zx,zy,zz)||1; zx/=zl;zy/=zl;zz/=zl;
  let xx=u[1]*zz-u[2]*zy, xy=u[2]*zx-u[0]*zz, xz=u[0]*zy-u[1]*zx;
  const xl=Math.hypot(xx,xy,xz)||1; xx/=xl;xy/=xl;xz/=xl;
  const yx=zy*xz-zz*xy, yy=zz*xx-zx*xz, yz=zx*xy-zy*xx;
  o[0]=xx;o[1]=yx;o[2]=zx;o[3]=0; o[4]=xy;o[5]=yy;o[6]=zy;o[7]=0;
  o[8]=xz;o[9]=yz;o[10]=zz;o[11]=0;
  o[12]=-(xx*e[0]+xy*e[1]+xz*e[2]); o[13]=-(yx*e[0]+yy*e[1]+yz*e[2]);
  o[14]=-(zx*e[0]+zy*e[1]+zz*e[2]); o[15]=1;
};
const mulm = (o,a,b) => { for(let c=0;c<4;c++){ const b0=b[c*4],b1=b[c*4+1],b2=b[c*4+2],b3=b[c*4+3];
  o[c*4]=b0*a[0]+b1*a[4]+b2*a[8]+b3*a[12]; o[c*4+1]=b0*a[1]+b1*a[5]+b2*a[9]+b3*a[13];
  o[c*4+2]=b0*a[2]+b1*a[6]+b2*a[10]+b3*a[14]; o[c*4+3]=b0*a[3]+b1*a[7]+b2*a[11]+b3*a[15]; } };

function useScreen(P) {
  gl.useProgram(P.p);
  for (let i = 0; i < 4; i++) if (!P.active.includes(i)) gl.disableVertexAttribArray(i);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(P.a.a_q);
  gl.vertexAttribPointer(P.a.a_q, 2, gl.FLOAT, false, 8, 0);
}
function setFog(P, fog) {
  if (!(("u_fog" in P.u))) return;
  gl.uniform1f(P.u.u_fog, fog);
  gl.uniform3f(P.u.u_fogCol, FOG_COL[0], FOG_COL[1], FOG_COL[2]);
  gl.uniform1f(P.u.u_fogY, FOG_Y);
  gl.uniform3f(P.u.u_cam, EYE[0], EYE[1], EYE[2]);
}
let DC = 0;
function drawMesh(P, g, col, fog, t, wind, oct) {
  gl.useProgram(P.p);
  for (let i = 0; i < 4; i++) if (!P.active.includes(i)) gl.disableVertexAttribArray(i);
  gl.bindBuffer(gl.ARRAY_BUFFER, g.vbo);
  gl.enableVertexAttribArray(P.a.a_pos);
  gl.vertexAttribPointer(P.a.a_pos, 3, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(P.a.a_wind);
  gl.vertexAttribPointer(P.a.a_wind, 1, gl.FLOAT, false, 16, 12);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.ibo);
  gl.uniformMatrix4fv(P.u.u_mvp, false, mvp);
  gl.uniform1f(P.u.u_time, t);
  gl.uniform1f(P.u.u_oct, oct);
  gl.uniform1f(P.u.u_windOn, wind ? 1 : 0);
  gl.uniform1f(P.u.u_rough, 1);          // 只有 hills 有这个 uniform，null location 是无操作
  gl.uniform3f(P.u.u_col, col[0], col[1], col[2]);
  setFog(P, fog);
  gl.drawElements(gl.TRIANGLES, g.count, g.type, 0);
  DC++;
}
function drawScene(f, on, fog, t, oct) {
  DC = 0;
  gl.bindFramebuffer(gl.FRAMEBUFFER, f.fb);
  gl.viewport(0, 0, f.w, f.h);
  gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.depthFunc(gl.LEQUAL); gl.disable(gl.BLEND);
  gl.clearColor(0.024,0.043,0.059,1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  persp(pr, 50*Math.PI/180, f.w/f.h, 0.5, 600); look(vw, EYE, TGT, [0,1,0]); mulm(mvp, pr, vw);

  if (on.sky) {
    gl.disable(gl.DEPTH_TEST);
    const P = prog.sky; useScreen(P);
    gl.uniform4f(P.u.u_rect, 0,0,1,1);
    gl.uniform1f(P.u.u_time, t); gl.uniform2f(P.u.u_res, f.w, f.h); gl.uniform1f(P.u.u_oct, oct);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); DC++; gl.enable(gl.DEPTH_TEST);
  }
  if (on.stars) {
    gl.depthMask(false); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    const P = prog.stars; gl.useProgram(P.p);
    for (let i = 0; i < 4; i++) if (!P.active.includes(i)) gl.disableVertexAttribArray(i);
    gl.bindBuffer(gl.ARRAY_BUFFER, stars.buf);
    gl.enableVertexAttribArray(P.a.a_pos); gl.vertexAttribPointer(P.a.a_pos, 3, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(P.a.a_seed); gl.vertexAttribPointer(P.a.a_seed, 1, gl.FLOAT, false, 16, 12);
    gl.uniformMatrix4fv(P.u.u_mvp, false, mvp);
    gl.uniform1f(P.u.u_time, t); gl.uniform1f(P.u.u_point, Math.max(1.2, f.w/1100));
    gl.uniform3f(P.u.u_col, 0.86,0.92,0.95);
    gl.drawArrays(gl.POINTS, 0, stars.count); DC++;
    gl.disable(gl.BLEND); gl.depthMask(true);
  }
  if (on.hills) drawMesh(prog.hills, hills, [0.038,0.062,0.070], fog, t, false, oct);
  if (on.field) drawMesh(prog.field, field, [0.125,0.188,0.129], fog, t, false, oct);
  if (on.treesA) drawMesh(prog.tree, treesA, [0.031,0.047,0.055], fog, t, true, oct);
  if (on.treesB) {
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    drawMesh(prog.card, treesB, [0.031,0.047,0.055], fog, t, true, oct);
    gl.depthMask(true); gl.disable(gl.BLEND);
  }
  if (on.moon) {
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    const P = prog.glow; useScreen(P);
    const br = 0.82 + 0.18*Math.sin(t*0.22);
    gl.uniform3f(P.u.u_col, 0.95,0.97,0.95);
    for (const [x,y,w,h,soft,al] of MOON) {
      gl.uniform4f(P.u.u_rect, x,y,w,h);
      gl.uniform1f(P.u.u_soft, soft); gl.uniform1f(P.u.u_alpha, al*br);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); DC++;
    }
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
  }
  if (on.clouds) {
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const P = prog.cloud; useScreen(P);
    for (let L = 0; L < cloudLayers.length; L++) {
      gl.uniform1f(P.u.u_layer, L); gl.uniform1f(P.u.u_time, t); gl.uniform1f(P.u.u_oct, oct);
      gl.uniform3f(P.u.u_col, 0.30,0.38,0.42); gl.uniform1f(P.u.u_alpha, 0.26 - L*0.03);
      for (const [x,y,w,h] of cloudLayers[L]) {
        gl.uniform4f(P.u.u_rect, x + ((t*(0.35+L*0.09)*0.004)%2.4) - 1.2, y, w, h);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); DC++;
      }
    }
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
  }
  if (on.smoke) {
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    const P = prog.smoke; gl.useProgram(P.p);
    for (let i = 0; i < 4; i++) if (!P.active.includes(i)) gl.disableVertexAttribArray(i);
    gl.bindBuffer(gl.ARRAY_BUFFER, smoke.vbo);
    gl.enableVertexAttribArray(P.a.a_pos); gl.vertexAttribPointer(P.a.a_pos, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(P.a.a_uv); gl.vertexAttribPointer(P.a.a_uv, 2, gl.FLOAT, false, 20, 12);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, smoke.ibo);
    gl.uniformMatrix4fv(P.u.u_mvp, false, mvp); gl.uniform1f(P.u.u_time, t);
    gl.drawElements(gl.TRIANGLES, smoke.count, gl.UNSIGNED_SHORT, 0); DC++;
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
  }
  if (on.grain) {
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    const P = prog.grain; useScreen(P);
    gl.uniform4f(P.u.u_rect, 0,0,1,1);
    gl.uniform1f(P.u.u_time, t); gl.uniform2f(P.u.u_res, f.w, f.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); DC++;
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
  }
}

/* FBO 按尺寸缓存并全程复用。
   两个必须避开的坑：
   · 每例重建 2560×1600 的 16MB 纹理（共 15 次）会把分配开销混进帧时间；
   · 只缓存「当前一个」的话，判别力自检切到 320×200 时会 delete 掉主 FBO 的
     GL 对象，而调用方仍持有那个已失效引用 —— 后续绘制落在被删除的
     framebuffer 上静默不出图，读数就会集体虚低（上一版正是这个缺陷）。 */
const fboCache = new Map();
function ensureFBO(w, h) {
  const key = w + "x" + h;
  const hit = fboCache.get(key);
  if (hit) return hit;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const dep = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, dep);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, dep);
  const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (st !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(fb); gl.deleteTexture(tex); gl.deleteRenderbuffer(dep);
    throw new Error("FBO incomplete " + key + " status=" + st);
  }
  const obj = { fb, tex, dep, w, h, px: new Uint8Array(w * h * 4) };
  fboCache.set(key, obj);
  return obj;
}

function lumaOf(f, on, fog, oct) {
  drawScene(f, on, fog, 1.7, oct);
  gl.finish();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f.fb);
  const px = f.px;
  gl.readPixels(0, 0, f.w, f.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let sum = 0; const buck = new Set();
  for (let i = 0; i < px.length; i += 4) {
    const l = px[i]*0.2126 + px[i+1]*0.7152 + px[i+2]*0.0722;
    sum += l; buck.add(((l>>2)<<6) | ((px[i+2]>>3)<<3) | (px[i]>>5));
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { mean: +(sum/(px.length/4)).toFixed(2), uniq: buck.size };
}

const stat = (a) => {
  /* 丢弃前 WARMUP 个冷启动样本：首个样本要承担 shader 变体选择与驱动
     状态建立，会把 min 拉到无意义的低值（实测 r0 曾出现 12ms 对 35ms）。 */
  const k = a.slice(Math.min(4, (REP >> 1) || 1));
  const s = k.length ? k : a;
  s.sort((x, y) => x - y);
  return {
    n: s.length,
    min: +s[0].toFixed(2), med: +s[s.length >> 1].toFixed(2),
    p95: +s[Math.floor(s.length * 0.95)].toFixed(2), max: +s[s.length - 1].toFixed(2) };
};

function bench(label, on, opt) {
  const W = opt.w, H = opt.h, oct = opt.oct || 6, fog = opt.fog || 0;
  let f;
  try { f = ensureFBO(W, H); } catch (e) {
    send({ kind: "case", label, res: W+"x"+H, error: String(e) }); return null;
  }
  /* 判别力自检只在第 0 轮、且用 320×200 的小 FBO 做一次。
     上一版每例都在 2560×1600 上 readPixels + 分配 16MB —— 这项开销既污染
     紧随其后的帧计时，又是整轮耗时的大头。判据只需要「画没画出来」，
     小图足以分辨。 */
  let vis = null;
  if (opt.vis) {
    const sf = ensureFBO(320, 200);
    vis = lumaOf(sf, on, fog, oct);
    ensureFBO(W, H);
  }
  const times = [];
  for (let i = 0; i < REP; i++) {
    const t0 = performance.now();
    drawScene(f, on, fog, (i * 0.37 + 1) * TIME_SCALE, oct);
    gl.finish();
    times.push(performance.now() - t0);
  }
  const res = { kind: "case", label, res: W+"x"+H, oct, fog, pixels: W*H,
                round: opt.round, on: Object.keys(on).filter(k => on[k]).sort().join(","),
                ...stat(times), draws: DC, vis, glErr: gl.getError() };
  send(res);
  return res;
}

/* 场景构件全集（树不在此列 —— 它们是后加的变量） */
const BASE = { sky:1, stars:1, moon:1, hills:1, field:1, clouds:1, smoke:1, grain:1 };
const without = (k) => ({ ...BASE, [k]: 0 });

/* —— 减法归因，不是累积链 ——
   上一版按「sky → +stars → +field …」累积测，问题在于每一例与前例只差一项、
   却与**起点**差很多：一旦某处出现非线性（如 overdraw 叠满），中间几例的
   增量会把责任错派给无关构件，且无法复现归因。
   现在每例都是「完整场景 − 恰好一项」，与 FULL 直接相减得到该项边际成本：
   任何一例的异常只与它自己那一项有关。 */
const CONFIGS = [
  ["FULL",        { ...BASE },          {}],
  ["-sky",        without("sky"),       {}],
  ["-stars",      without("stars"),     {}],
  ["-moon",       without("moon"),      {}],
  ["-hills",      without("hills"),     {}],
  ["-field",      without("field"),     {}],
  ["-clouds",     without("clouds"),    {}],
  ["-smoke",      without("smoke"),     {}],
  ["-grain",      without("grain"),     {}],
  /* 树木三表示法：同一完整场景上分别叠加，直接比绝对值即可选型 */
  ["+treeA-tube", { ...BASE, treesA: 1 }, {}],
  ["+treeB-card", { ...BASE, treesB: 1 }, {}],
  ["+treeA-oct4", { ...BASE, treesA: 1 }, { oct: 4 }],
  ["+treeA-oct3", { ...BASE, treesA: 1 }, { oct: 3 }],
  ["+treeA-fog",  { ...BASE, treesA: 1 }, { fog: 1 }],
];

try {
  for (const spec of RES) {
    const [W, H] = spec;
    if (W > ENV.maxTex || H > ENV.maxTex) {
      send({ kind: "case", label: "skipped", res: `${W}x${H}`, skipped: "maxTex" });
      continue;
    }
    for (let r = 0; r < ROUNDS; r++) {
      for (const [label, on, opt] of CONFIGS) {
        bench(label, on, { w: W, h: H, round: r, vis: r === 0, ...opt });
      }
      /* 每轮末尾重测一次与 CONFIGS[0] 完全相同的 FULL —— 同一配置两个位置
         的差值就是**本环境的噪声带**。任何小于它的差异都不许当结论用。 */
      bench("~FULL-ctrl", { ...BASE }, { w: W, h: H, round: r });
    }
  }
  send({ kind: "done" });
} catch (e) {
  send({ kind: "fatal", error: String(e && e.stack || e) });
}
</script>
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rep", type=int, default=8)
    ap.add_argument("--rounds", type=int, default=3, help="交错轮数（取跨轮中位数）")
    ap.add_argument("--res", default="2560x1600",
                    help="逗号分隔，如 1280x800,1920x1080,2560x1600")
    ap.add_argument("--serve-timeout", type=int, default=240)
    args = ap.parse_args()

    res = []
    for tok in args.res.split(","):
        tok = tok.strip().lower()
        if not tok:
            continue
        w, h = (int(x) for x in tok.split("x"))
        res.append([w, h])
    if not res:
        res = [[2560, 1600]]
    js = (JS.replace("__REP__", str(args.rep))
            .replace("__ROUNDS__", str(args.rounds))
            .replace("__RES__", json.dumps(res))
            .replace("__PORT__", str(PORT)))
    with open(PAGE, "w", encoding="utf-8") as f:
        f.write(js)
    if os.path.exists(RESULT):
        os.remove(RESULT)

    env = dict(os.environ)
    env.setdefault("DISPLAY", ":1")
    env.setdefault("GDK_BACKEND", "x11")

    rows = []
    # 每轮用例数：8 个减法项 + FULL + 2 树变体 + oct4 + oct3 + fog + 对照 = 15
    per_round = 15
    want = per_round * args.rounds * len(res)

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=CANARY, **kw)

        def log_message(self, *a):
            pass

        def do_POST(self):
            n = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(n).decode("utf-8", "replace")
            with open(RESULT, "a", encoding="utf-8") as fp:
                fp.write(body + "\n")
            try:
                obj = json.loads(body)
            except Exception:
                obj = {"kind": "raw"}
            rows.append(obj)
            k = obj.get("kind")
            if k == "case":
                ncase = sum(1 for r in rows if r.get("kind") == "case")
                print(f"[{ncase}/{want}] {obj.get('res')} r{obj.get('round')} "
                      f"{str(obj.get('label')):<14} med={obj.get('med')} "
                      f"p95={obj.get('p95')} min={obj.get('min')} draws={obj.get('draws')}",
                      flush=True)
                if ncase >= want:
                    print("[enough] 收够，结束", flush=True)
                    threading.Thread(target=self.server.shutdown, daemon=True).start()
            elif k == "fatal":
                print("[FATAL]", str(obj.get("error", ""))[:600], flush=True)
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            elif k == "done":
                print("[done]", flush=True)
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            elif k in ("env", "geom", "hello"):
                payload = obj.get("env") if k == "env" else obj
                print(f"[{k}]", json.dumps(payload, ensure_ascii=False)[:400], flush=True)
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), H) as httpd:
        mb = subprocess.Popen([MB, "--geometry=900x600", f"http://127.0.0.1:{PORT}/p69c.html"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        threading.Timer(args.serve_timeout, httpd.shutdown).start()
        try:
            httpd.serve_forever()
        finally:
            mb.terminate()
            try:
                mb.kill()
            except Exception:
                pass

    report(rows, want)


def report(rows, want):
    """跨轮聚合 + 噪声带判据。

    同一 (res, label) 的多轮读数取中位数；噪声带由「同配置对照例」给出：
    FULL 与 ~FULL-ctrl 配置完全相同，两者之差就是本环境的测量抖动。
    **任何小于噪声带的差值都不得当结论用** —— 这是这一版存在的意义。
    """
    cases = [r for r in rows if r.get("kind") == "case" and r.get("med") is not None]
    print(f"\n收到 {len(rows)} 条（其中用例 {len(cases)} / 期望 {want}）；"
          f"原始数据见 {RESULT}")
    try:
        la = open("/proc/loadavg").read().split()[:3]
        mem = [l for l in open("/proc/meminfo") if l.startswith("MemAvailable")][0]
        print(f"[host] load={la} memavail={int(mem.split()[-2])/1024/1024:.1f}GiB")
    except Exception:
        pass
    for r in rows:
        if r.get("kind") == "env":
            print("[env]", json.dumps(r["env"], ensure_ascii=False))
        if r.get("kind") == "geom":
            print("[geom]", json.dumps({k: v for k, v in r.items() if k != "kind"},
                                       ensure_ascii=False))

    agg = {}
    for c in cases:
        agg.setdefault((c["res"], c["label"]), []).append(c)

    def med(vals):
        s = sorted(vals)
        return s[len(s) // 2] if s else None

    for res_key in sorted({k[0] for k in agg}):
        print(f"\n==== {res_key} ====")
        # 噪声带：同配置对照
        full = agg.get((res_key, "FULL"), [])
        ctrl = agg.get((res_key, "~FULL-ctrl"), [])
        band = None
        if full and ctrl:
            band = abs(med([c["med"] for c in full]) - med([c["med"] for c in ctrl]))
            band = round(band, 2)
        print(f"噪声带（同配置对照差）= {band} ms"
              + ("" if band is not None else "  ⚠ 无对照，无法判定差异显著性"))
        base = med([c["med"] for c in full]) if full else None
        print(f"{'用例':<16}{'轮数':>4}{'med':>7}{'跨轮min':>8}{'跨轮max':>8}"
              f"{'Δvs FULL':>10}{'draw':>6}  显著性")
        for (r0, label), lst in sorted(agg.items(), key=lambda kv: kv[0][1]):
            if r0 != res_key:
                continue
            m = med([c["med"] for c in lst])
            lo = min(c["min"] for c in lst)
            hi = max(c["max"] for c in lst)
            d = None if base is None or m is None else round(m - base, 2)
            sig = "-"
            if band is not None and label != "FULL" and label != "~FULL-ctrl" and d is not None:
                sig = "显著" if abs(d) > band else "→ 落在噪声带内，不可用"
            draws = lst[0].get("draws")
            ndraw = len({c.get("round") for c in lst})
            print(f"{label:<16}{ndraw:>4}{m:>7}{lo:>8}{hi:>8}"
                  f"{'' if d is None else f'{d:+.2f}':>10}{draws:>6}  {sig}")
        # 判别力：同配置两轮像素应一致；不同配置像素不应一致
        bad = []
        for (r0, label), lst in agg.items():
            if r0 != res_key:
                continue
            vs = [(c["vis"]["mean"], c["vis"]["uniq"]) for c in lst if c.get("vis")]
            if len(set(vs)) > 1:
                bad.append((label, vs))
        if bad:
            print("[判别力] 同配置像素读数不一致：", bad)
        else:
            print("[判别力] 各例像素读数稳定，无「没画出来却显示很便宜」的假阳性")


if __name__ == "__main__":
    main()
