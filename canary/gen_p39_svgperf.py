#!/usr/bin/env python3
"""P39：壁纸 SVG 的整窗渲染成本实测 —— 定位「聚焦/点击卡顿」的元凶。

用户线索（关键）：「切换到 mobo-product 就没事了」。
两张素材的静态特征差异巨大：
    lit-mountain   1.4MB / 1322 path / 27 filter 引用 / 11 动画 / 3 feTurbulence
    mobo-product   140KB /  370 path /  0 filter        / 117 动画

所以问题不在「有没有动画」，而在**每帧要不要重新栅格化矢量 + 重算滤镜**。

测法：把 SVG 以 <img src="data:..."> 加载（与产品内 wallpaper.ts 完全同一路径），
铺满窗口尺寸，然后量 rAF 帧间隔。对照组：
    A  lit-mountain 原样
    B  mobo-product 原样
    C  lit-mountain 但剥掉所有 <animate*>（静态化）—— 分离「动画成本」与「静态栅格化成本」
    D  lit-mountain 但剥掉 filter 引用 —— 分离「滤镜成本」
    E  纯 CSS 渐变背景（基线）

判据：med/p95 帧间隔。>16.7ms 即掉帧。
若 C 明显快于 A ⇒ 动画驱动的重绘是主因；
若 D 明显快于 A ⇒ 滤镜是主因；
若 C/D 都不快 ⇒ 是矢量本身的栅格化成本（1322 path）。

⚠ 必须让窗口有真实尺寸：MiniBrowser 无 WM 时窗口只有 10x10，
  那样测出来的栅格化成本毫无意义。用 --geometry 指定，并在页面里回报实际 innerWidth。
"""
import base64
import json
import os
import re
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p39-svgperf.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971


def load_svg(name):
    return open(os.path.join(ROOT, "svgs", name), encoding="utf-8").read()


def strip_anim(s):
    # 去掉所有 SMIL 动画元素（自闭合与成对两种写法）
    s = re.sub(r"<animateTransform\b[^>]*/>", "", s)
    s = re.sub(r"<animate\b[^>]*/>", "", s)
    s = re.sub(r"<animateTransform\b.*?</animateTransform>", "", s, flags=re.S)
    s = re.sub(r"<animate\b.*?</animate>", "", s, flags=re.S)
    return s


def strip_filter(s):
    return re.sub(r'\sfilter="url\(#[^"]+\)"', "", s)


def data_url(s):
    return "data:image/svg+xml;base64," + base64.b64encode(s.encode("utf-8")).decode()


def main():
    lit = load_svg("lit-mountain.svg")
    mobo = load_svg("mobo-product.svg")
    # 候选修复变体
    # G: 动画移到 mask 外（遮罩随之平移 —— 语义可能变，需目视验收）
    pat = re.compile(r'(<g mask="url\(#cm\d+\)">)(<g>)(<animateTransform[^>]*/>)(.*?)(</g>)(</g>)', re.S)
    maskout = pat.sub(lambda m: m.group(2)+m.group(3)+m.group(1)+m.group(4)+m.group(6)+m.group(5), lit)
    # H: 只去掉 8 个 mask 内的云动画，保留其余 2 个（雾/光呼吸）
    onlycloud = re.sub(r'(<g mask="url\(#cm\d+\)"><g>)<animateTransform[^>]*/>', r'\1', lit)
    cases = {
        "I_lit_static_cssanim": strip_anim(lit),   # 由页面给它加 CSS 动画
        "G_lit_maskout": maskout,
        "H_lit_nocloudanim": onlycloud,
        "A_lit_full": lit,
        "B_mobo_full": mobo,
        "C_lit_noanim": strip_anim(lit),
        "D_lit_nofilter": strip_filter(lit),
        "E_lit_noanim_nofilter": strip_filter(strip_anim(lit)),
    }
    urls = {k: data_url(v) for k, v in cases.items()}
    sizes = {k: len(v) for k, v in cases.items()}

    html = """<!doctype html>
<meta charset="utf-8">
<style>
  html,body { margin:0; height:100%; overflow:hidden; background:#10151c; }
  #wp { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; }
  /* 模拟终端玻璃：产品内它在壁纸之上，会强制每帧采样合成 */
  #glass { position:absolute; inset:0; background:rgba(16,21,28,.5);
           backdrop-filter:blur(0px) saturate(1.9); }
  @keyframes drift { from { transform:translateX(-30px); } to { transform:translateX(0); } }
  #grad { position:absolute; inset:0; display:none;
          background:linear-gradient(160deg,#1b2430,#243040); }
</style>
<img id="wp" alt="">
<div id="grad"></div>
<div id="glass"></div>
<script>
const CASES = __CASES__;
const SIZES = __SIZES__;
const img = document.getElementById('wp');
const grad = document.getElementById('grad');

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
  const out = { viewport: { w: innerWidth, h: innerHeight }, sizes: SIZES, cases: {} };
  for (const [name, url] of Object.entries(CASES)) {
    grad.style.display='none'; img.style.display='';
    img.style.animation = '';
    img.src = url;
    try { await img.decode(); } catch(e) {}
    await new Promise(r=>setTimeout(r,400));   // 让首帧栅格化与动画稳定
    if (name === 'I_lit_static_cssanim') {
      // 静态 SVG 只栅格化一次，之后由合成器平移整层 —— 不重画矢量
      img.style.animation = 'drift 322s linear infinite';
      await new Promise(r=>setTimeout(r,200));
    }
    out.cases[name] = await rafStats(70);
  }
  // 基线：纯 CSS 渐变，无 SVG
  img.style.display='none'; grad.style.display='block';
  await new Promise(r=>setTimeout(r,300));
  out.cases['F_css_gradient'] = await rafStats(70);

  fetch('http://127.0.0.1:__PORT__/', { method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(out) }).catch(()=>{});
})();
</script>
"""
    html = html.replace("__CASES__", json.dumps(urls))
    html = html.replace("__SIZES__", json.dumps(sizes))
    html = html.replace("__PORT__", str(PORT))
    open(PAGE, "w", encoding="utf-8").write(html)
    print(f"[p39] 页面 {os.path.getsize(PAGE)/1024/1024:.1f} MB")

    env = dict(os.environ)
    env.setdefault("DISPLAY", ":1")
    env.setdefault("GDK_BACKEND", "x11")
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p39"],
                             cwd=CANARY, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(1.2)
    # 给足窗口尺寸：栅格化成本与面积成正比，10x10 的窗口测不出真实开销
    mb = subprocess.Popen([MB, "--geometry=1600x1000", f"http://127.0.0.1:{PORT}/p39-svgperf.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p39-result.json")
    if os.path.exists(rf):
        os.remove(rf)
    for _ in range(120):
        if os.path.exists(rf):
            break
        time.sleep(1)
    mb.terminate(); serve.terminate(); time.sleep(0.3)
    for p in (mb, serve):
        try: p.kill()
        except Exception: pass
    if not os.path.exists(rf):
        print("!! 超时", file=sys.stderr); return 1

    d = json.load(open(rf, encoding="utf-8"))
    print("视口:", d["viewport"])
    print(f"\n{'用例':26s} {'SVG字节':>10s} {'med':>7s} {'p95':>7s} {'max':>7s}")
    for k, v in d["cases"].items():
        sz = d["sizes"].get(k, 0)
        flag = "  ⚠掉帧" if v["p95"] > 16.7 else ""
        print(f"{k:26s} {sz:10d} {v['med']:7.2f} {v['p95']:7.2f} {v['max']:7.2f}{flag}")

    c = d["cases"]
    print("\n===== 归因 =====")
    a = c["A_lit_full"]["p95"]
    for k, label in [("C_lit_noanim", "剥动画"), ("D_lit_nofilter", "剥滤镜"),
                     ("E_lit_noanim_nofilter", "剥动画+滤镜")]:
        if k in c:
            gain = a - c[k]["p95"]
            print(f"{label:14s} p95 {c[k]['p95']:6.2f}ms  相对原样 {gain:+6.2f}ms")
    return 0


if __name__ == "__main__":
    sys.exit(main())