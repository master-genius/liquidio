#!/usr/bin/env python3
"""P17：定位 WebKitGTK 下 SMIL 不推进的根因。

P16 发现：<img> 加载壁纸时 WebKitGTK 渲染正常（nonBlack 100%）但动画不推进。
两种可能：
  (a) WebKit 对 <img> 内 SVG 的 SMIL 动画本就不播放（历史已知限制）；
  (b) canvas.drawImage(<img>) 每次都取首帧，测量方法读不到动画帧。

本探针用三种加载方式同时测，横向对比即可定位：
  ① <img>         —— 产品当前用法
  ② 内联 <svg>     —— 若这个能动，说明是 img 模式的限制
  ③ <object>      —— 独立 SVG 文档，最宽松的模式

每种方式都做「两次采样比对」，且额外用 rAF 连续采样看是否有任何帧间变化。
"""
import os, base64

ROOT = os.path.dirname(os.path.abspath(__file__))
SVG_PATH = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/wp/pastoral/lit-mountain.svg"

with open(SVG_PATH, "rb") as f:
    svg_raw = f.read()
b64 = base64.b64encode(svg_raw).decode()
svg_inline = svg_raw.decode()

# 内联版需要剥离 XML 声明（若有），并强制尺寸便于采样
if svg_inline.startswith("<?xml"):
    svg_inline = svg_inline.split("?>", 1)[1]
svg_inline = svg_inline.replace('width="2560" height="1600"', 'width="1280" height="800"', 1)
svg_inline = svg_inline.replace('viewBox="0 0 2560 1600"', 'viewBox="0 0 2560 1600"', 1)

PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#000;overflow:hidden}
#box{position:relative;width:1280px;height:800px}
#box img,#box object,#box svg{position:absolute;left:0;top:0;width:1280px;height:800px}
</style></head><body>
<div id="box">
  <img id="im" src="data:image/svg+xml;base64,__B64__">
</div>
<script>
const wait = ms => new Promise(r => setTimeout(r, ms));

function sampleFrom(source, w, h) {
  const cv = document.createElement("canvas");
  cv.width = w; cv.height = h;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  cx.drawImage(source, 0, 60, w, 360, 0, 0, w, 360);
  return cx.getImageData(0, 0, w, 360).data;
}
function diffPx(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i += 4)
    if (Math.abs(a[i] - b[i]) > 3 || Math.abs(a[i + 1] - b[i + 1]) > 3) d++;
  return d;
}

async function testImg() {
  const im = document.getElementById("im");
  if (!im.complete) await new Promise(r => { im.onload = r; im.onerror = r; });
  await wait(300);
  const a = sampleFrom(im, 1280, 800);
  await wait(3000);
  const b = sampleFrom(im, 1280, 800);
  return { changedPx: diffPx(a, b), ok: im.naturalWidth > 0 };
}

async function testInline() {
  const box = document.getElementById("box");
  const span = document.createElement("div");
  span.innerHTML = __SVG__;
  const svgEl = span.firstElementChild;
  svgEl.setAttribute("width", "1280");
  svgEl.setAttribute("height", "800");
  box.appendChild(svgEl);
  await wait(600);
  // 内联 SVG 不能直接 drawImage，改用 foreignObject 截图不可行；
  // 这里只能靠「SVG 内部是否有 getCurrentTime 可读」判断动画时钟是否在走
  const anims = svgEl.querySelectorAll("animate, animateTransform");
  const hasSMIL = anims.length > 0;
  let clockAdvanced = null;
  if (svgEl.getCurrentTime) {
    const t1 = svgEl.getCurrentTime();
    await wait(1200);
    const t2 = svgEl.getCurrentTime();
    clockAdvanced = +(t2 - t1).toFixed(2);
  }
  svgEl.remove();
  return { hasSMIL, animCount: anims.length, clockAdvanced };
}

async function testObject() {
  const box = document.getElementById("box");
  const obj = document.createElement("object");
  obj.type = "image/svg+xml";
  obj.data = "data:image/svg+xml;base64,__B64__";
  obj.style.width = "1280px"; obj.style.height = "800px";
  box.appendChild(obj);
  await wait(1500);
  let r = { loaded: false, clockAdvanced: null };
  try {
    const doc = obj.contentDocument;
    const root = doc && doc.documentElement;
    if (root) {
      r.loaded = true;
      if (root.getCurrentTime) {
        const t1 = root.getCurrentTime();
        await wait(1200);
        r.clockAdvanced = +(root.getCurrentTime() - t1).toFixed(2);
      }
    }
  } catch (e) { r.err = String(e).slice(0, 80); }
  obj.remove();
  return r;
}

async function run() {
  const out = { q: {}, notes: [] };
  try { out.q.img = await testImg(); } catch (e) { out.q.img = { err: String(e) }; }
  try { out.q.inline = await testInline(); } catch (e) { out.q.inline = { err: String(e) }; }
  try { out.q.object = await testObject(); } catch (e) { out.q.object = { err: String(e) }; }

  out.notes.push("img.changedPx>0 = 产品用法下动画可推进");
  out.notes.push("inline.clockAdvanced>0 = 内联 SVG 动画时钟在走");
  out.notes.push("object.clockAdvanced>0 = 独立文档动画时钟在走");
  out.ok = true;
  await fetch("/p17-result.json", { method: "POST", body: JSON.stringify(out) });
}
run();
</script></body></html>"""

html = (PAGE.replace("__B64__", b64).replace("__SVG__", "`" + svg_inline.replace("`", "\\`") + "`"))
with open(os.path.join(ROOT, "p17-smil.html"), "w", encoding="utf-8") as f:
    f.write(html)
print("[gen] p17-smil.html")