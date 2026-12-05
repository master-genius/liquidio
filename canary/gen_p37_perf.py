#!/usr/bin/env python3
"""P37：设置面板卡顿的成本分解实测。

目的：把「打开设置就卡」拆成可归因的几笔开销，用真实引擎量出各段耗时，
而不是靠读代码猜。测四组：

  A. 磨砂噪点贴图生成（frostNoiseUrl）
     256×256 = 65536 像素循环 + toDataURL PNG 编码。
     拖「磨砂程度」滑杆时每一格 alpha 都变 → 缓存 key 全变 → 每格重算。
     量：单次生成耗时、连续 20 格（模拟拖动）总耗时。

  B. backdrop-filter 的实际渲染成本
     对比同尺寸面板在 none / blur(24px) / blur(25px)+saturate 下的
     帧间隔（rAF P95）。这是「关闭液态玻璃仍卡」的关键对照：
     .modal 的 backdrop-filter 由 overlayMaterial 决定，与壁纸开关无关。

  C. 主题色板渲染成本
     43 张卡片 × 每张若干色块，一次 innerHTML 重建。
     量：构建 + 强制布局耗时。

  D. CSS 变量批量写入的代价
     applySettings 每次写十几个 --var，每个都可能触发全树样式重算。
     量：连续写 14 个变量后强制 reflow 的耗时。

判据：单段 >16.7ms 即掉一帧（60fps）；拖动场景看累计。
"""
import json
import os
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p37-perf.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971

PAGE_HTML = """<!doctype html>
<meta charset="utf-8">
<style>
  :root { --term-bg:#10151c; --term-fg:#d8dee9; --mat-backdrop:none; --mat-tint:rgba(16,21,28,.9); }
  html,body { margin:0; height:100%; background:#10151c; overflow:hidden; }
  #bg { position:absolute; inset:0;
        background: repeating-linear-gradient(45deg,#1b2430 0 12px,#243040 12px 24px); }
  .panel { position:absolute; left:60px; top:60px; width:860px; height:600px;
           background:var(--mat-tint); border-radius:10px;
           backdrop-filter:var(--mat-backdrop);
           -webkit-backdrop-filter:var(--mat-backdrop); }
  .row { height:22px; margin:6px 12px; background:rgba(255,255,255,.05); }
</style>
<div id="bg"></div>
<div class="panel" id="panel"></div>
<script>
const out = {};
const root = document.documentElement;

// ---------- A. 磨砂噪点贴图 ----------
// 逐字复刻 themes.ts 的 frostNoiseUrl 主体（不含缓存）
function makeFrost(bg, alpha) {
  const m = bg.replace('#','');
  const br = parseInt(m.slice(0,2),16)||0;
  const bgc = parseInt(m.slice(2,4),16)||0;
  const bb = parseInt(m.slice(4,6),16)||0;
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return 'none';
  const img = ctx.createImageData(size,size);
  const clamp = v => (v<0?0:v>255?255:v|0);
  for (let i=0;i<img.data.length;i+=4) {
    const j = (Math.random()*2-1)*26;
    img.data[i]   = clamp(br+j);
    img.data[i+1] = clamp(bgc+j);
    img.data[i+2] = clamp(bb+j);
    img.data[i+3] = alpha;
  }
  ctx.putImageData(img,0,0);
  return 'url(' + c.toDataURL('image/png') + ')';
}

function benchFrostSplit() {
  const size=256, bg='#10151c';
  const m=bg.replace('#','');
  const br=parseInt(m.slice(0,2),16), bgc=parseInt(m.slice(2,4),16), bb=parseInt(m.slice(4,6),16);
  const c=document.createElement('canvas'); c.width=c.height=size;
  const ctx=c.getContext('2d');
  const clamp=v=>(v<0?0:v>255?255:v|0);
  const img=ctx.createImageData(size,size);
  let t=performance.now();
  for(let i=0;i<img.data.length;i+=4){
    const j=(Math.random()*2-1)*26;
    img.data[i]=clamp(br+j); img.data[i+1]=clamp(bgc+j);
    img.data[i+2]=clamp(bb+j); img.data[i+3]=45;
  }
  const loopMs=performance.now()-t;
  t=performance.now(); ctx.putImageData(img,0,0);
  const putMs=performance.now()-t;
  t=performance.now(); const png=c.toDataURL('image/png');
  const pngMs=performance.now()-t;
  t=performance.now(); const jpg=c.toDataURL('image/jpeg',0.7);
  const jpgMs=performance.now()-t;
  t=performance.now(); const webp=c.toDataURL('image/webp',0.7);
  const webpMs=performance.now()-t;
  return { loopMs:+loopMs.toFixed(2), putMs:+putMs.toFixed(2),
           pngMs:+pngMs.toFixed(2), pngBytes:png.length,
           jpgMs:+jpgMs.toFixed(2), jpgBytes:jpg.length,
           webpMs:+webpMs.toFixed(2), webpBytes:webp.length };
}

// ---------- A3. 方案验证：alpha 交给 CSS opacity，贴图只按颜色缓存 ----------
// 假设：噪点是静态平铺纹理，唯一随滑杆变化的是 alpha。
// 若把 alpha 从贴图里剥离（改用 ::before 的 opacity），
// 那么同一主题色只需生成一次贴图，拖滑杆时零生成成本。
function benchFrostFixedAlpha() {
  // 固定 alpha=255 生成一次（模拟「每个主题色只生成一次」）
  let t = performance.now();
  const once = makeFrost('#10151c', 255);
  const genOnce = performance.now() - t;
  // 之后拖 20 格：只改一个 CSS 变量（opacity），不再生成贴图
  const el = document.getElementById('bg');
  t = performance.now();
  for (let s=0;s<=100;s+=5) {
    el.style.opacity = String(s/100);
    void el.offsetWidth;
  }
  const drag20 = performance.now() - t;
  return { genOnceMs:+genOnce.toFixed(2), drag20Ms:+drag20.toFixed(2),
           perStepMs:+(drag20/21).toFixed(3), urlBytes:once.length };
}

function benchFrost() {
  // 单次
  let t0 = performance.now();
  makeFrost('#10151c', 45);
  const single = performance.now() - t0;
  // 模拟拖「磨砂程度」滑杆 0→100 共 20 格：每格 alpha 不同 → 缓存必 miss
  t0 = performance.now();
  let urlLen = 0;
  for (let s=0; s<=100; s+=5) {
    const a = Math.round(s*0.45);
    urlLen = makeFrost('#10151c', a).length;
  }
  const drag20 = performance.now() - t0;
  return { singleMs: +single.toFixed(2), drag20Ms: +drag20.toFixed(2),
           perStepMs: +(drag20/21).toFixed(2), urlBytes: urlLen };
}

// ---------- B. backdrop-filter 渲染成本 ----------
function fillPanel(n) {
  const p = document.getElementById('panel');
  p.textContent = '';
  for (let i=0;i<n;i++) {
    const d = document.createElement('div');
    d.className = 'row';
    p.appendChild(d);
  }
}

function rafStats(frames) {
  return new Promise(res => {
    const ts = [];
    let last = performance.now();
    let n = 0;
    function tick() {
      const now = performance.now();
      ts.push(now - last);
      last = now;
      if (++n < frames) requestAnimationFrame(tick);
      else {
        const s = ts.slice(3).sort((a,b)=>a-b); // 丢掉前 3 帧预热
        res({
          med: +s[Math.floor(s.length/2)].toFixed(2),
          p95: +s[Math.floor(s.length*0.95)].toFixed(2),
          max: +s[s.length-1].toFixed(2),
        });
      }
    }
    requestAnimationFrame(tick);
  });
}

async function benchBackdrop() {
  fillPanel(20);
  const res = {};
  for (const [name, val] of [
    ['none', 'none'],
    ['blur6', 'blur(6px)'],
    ['blur24', 'blur(24px) saturate(1.55)'],
    ['blur25sat', 'blur(25px) saturate(1.9)'],
    ['blur60', 'blur(60px) saturate(1.55)'],
  ]) {
    root.style.setProperty('--mat-backdrop', val);
    void document.body.offsetWidth;      // 强制样式重算
    await new Promise(r=>setTimeout(r,120)); // 让合成稳定
    res[name] = await rafStats(40);
  }
  root.style.setProperty('--mat-backdrop','none');
  return res;
}

// ---------- C. 主题色板 ----------
function benchThemes(count) {
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:0;width:800px';
  document.body.appendChild(host);
  const t0 = performance.now();
  let html = '';
  for (let i=0;i<count;i++) {
    html += '<div class="theme-card" style="padding:6px;margin:4px;background:#1b2430">';
    html += '<div style="height:14px">Theme ' + i + '</div><div style="display:flex;gap:2px">';
    for (let k=0;k<16;k++) html += '<span style="width:12px;height:12px;background:hsl(' + (k*22) + ',50%,50%)"></span>';
    html += '</div></div>';
  }
  host.innerHTML = html;
  const buildMs = performance.now() - t0;
  const t1 = performance.now();
  void host.offsetHeight;   // 强制布局
  const layoutMs = performance.now() - t1;
  host.remove();
  return { count, buildMs:+buildMs.toFixed(2), layoutMs:+layoutMs.toFixed(2),
           totalMs:+(buildMs+layoutMs).toFixed(2) };
}

// ---------- D. CSS 变量批量写 ----------
function benchVars(n) {
  const names = ['--term-bg','--term-fg','--accent','--bg-alpha','--bg-rgba',
                 '--chrome-rgba','--titlebar-rgba','--ui-font','--tab-font',
                 '--tab-font-size','--ex-font-size','--frost-noise','--mat-tint','--mat-backdrop'];
  const t0 = performance.now();
  for (let r=0;r<n;r++) {
    for (const nm of names) {
      root.style.setProperty(nm, nm.includes('rgba')||nm.includes('tint')
        ? 'rgba(16,21,28,' + (0.5 + (r%10)/100) + ')' : '12px');
    }
    void document.body.offsetWidth;  // 每轮强制 reflow（模拟真实 applySettings 后的渲染）
  }
  const total = performance.now() - t0;
  return { rounds:n, varCount:names.length, totalMs:+total.toFixed(2),
           perRoundMs:+(total/n).toFixed(2) };
}

(async () => {
  out.A_frost = benchFrost();
  out.A_split = benchFrostSplit();
  out.A_fixed = benchFrostFixedAlpha();
  out.B_backdrop = await benchBackdrop();
  out.C_themes = benchThemes(43);
  out.D_vars = benchVars(20);
  fetch('http://127.0.0.1:8971/', { method:'POST',
    headers:{'Content-Type':'application/json'}, body: JSON.stringify(out) }).catch(()=>{});
})();
</script>
"""


def main():
    open(PAGE, "w", encoding="utf-8").write(PAGE_HTML)
    env = dict(os.environ)
    env.setdefault("DISPLAY", ":1")
    env.setdefault("GDK_BACKEND", "x11")

    serve = subprocess.Popen(
        [sys.executable, os.path.join(CANARY, "serve.py"), "p37"],
        cwd=CANARY, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p37-perf.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p37-result.json")
    if os.path.exists(rf):
        os.remove(rf)
    for _ in range(90):
        if os.path.exists(rf):
            break
        time.sleep(1)
    mb.terminate(); serve.terminate(); time.sleep(0.3)
    for p in (mb, serve):
        try: p.kill()
        except Exception: pass

    if not os.path.exists(rf):
        print("!! 超时未收到结果", file=sys.stderr)
        return 1
    d = json.load(open(rf, encoding="utf-8"))
    print(json.dumps(d, indent=2, ensure_ascii=False))

    print("\n===== 判读（单帧预算 16.7ms）=====")
    a = d["A_frost"]
    print(f"A 磨砂贴图 单次 {a['singleMs']}ms / 拖20格 {a['drag20Ms']}ms（每格 {a['perStepMs']}ms）")
    if a["perStepMs"] > 16.7:
        print("   ⚠ 每格就掉帧 —— 拖磨砂滑杆必卡")
    for k, v in d["B_backdrop"].items():
        flag = "  ⚠ 掉帧" if v["p95"] > 16.7 else ""
        print(f"B backdrop {k:10s} med={v['med']}ms p95={v['p95']}ms max={v['max']}ms{flag}")
    c = d["C_themes"]
    print(f"C 43张色板 build={c['buildMs']}ms layout={c['layoutMs']}ms 合计={c['totalMs']}ms")
    v = d["D_vars"]
    print("A2 分段:", json.dumps(d.get("A_split"),ensure_ascii=False))
    print("A3 定量alpha方案:", json.dumps(d.get("A_fixed"),ensure_ascii=False))
    print(f"D 变量批量写 每轮 {v['perRoundMs']}ms（{v['varCount']} 个变量 + 强制 reflow）")
    return 0


if __name__ == "__main__":
    sys.exit(main())