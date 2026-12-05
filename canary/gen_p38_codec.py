#!/usr/bin/env python3
"""P38：磨砂贴图编码格式选型 —— WebP 保真度与耗时实测。

背景：P37 实测 PNG 编码占 39ms（总 79ms 的 62%），因为随机噪点是最大熵数据，
PNG 的预测滤波完全失效。用户裁定换 WebP，但保持 256×256。

必须先回答两个问题，不能想当然：

  Q1 WebP 有损模式会不会抹平噪点？
     噪点的视觉价值在于「逐像素独立随机」。有损压缩按块做 DCT + 量化，
     高频分量最先被丢弃 —— 那正是噪点本身。若方差显著下降，
     质感就从「细密哑光」退化成「模糊色块」，属于功能退化，不可接受。
     判据：解码回像素后，逐通道标准差与原始值之比（保真率）。

  Q2 WebP 无损模式（quality=1 在部分实现里代表无损，需实测确认）耗时多少？
     若无损也慢，那就得在「保真」与「速度」之间取舍，交由用户裁定。

做法：同一份噪点数据分别用 png / webp(多档 quality) 编码，
再解码回 canvas 逐像素比对，量 std 保真率 + 编码耗时 + 字节数。
"""
import json
import os
import subprocess
import sys
import time

ROOT = "/wdata/wy/liquidio"
CANARY = os.path.join(ROOT, "canary")
PAGE = os.path.join(CANARY, "p38-codec.html")
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"
PORT = 8971

PAGE_HTML = """<!doctype html>
<meta charset="utf-8">
<body style="margin:0;background:#10151c">
<script>
const SIZE = 256;
const BG = '#10151c';

// 生成一份固定的噪点数据（用可复现的伪随机，保证各格式比对的是同一份数据）
function makeNoise() {
  const m = BG.replace('#','');
  const br = parseInt(m.slice(0,2),16), bgc = parseInt(m.slice(2,4),16), bb = parseInt(m.slice(4,6),16);
  const c = document.createElement('canvas'); c.width = c.height = SIZE;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const img = ctx.createImageData(SIZE, SIZE);
  const clamp = v => (v<0?0:v>255?255:v|0);
  let seed = 12345;
  const rnd = () => { seed = (seed*1103515245 + 12345) & 0x7fffffff; return seed/0x7fffffff; };
  for (let i=0;i<img.data.length;i+=4) {
    const j = (rnd()*2-1)*26;
    img.data[i]=clamp(br+j); img.data[i+1]=clamp(bgc+j);
    img.data[i+2]=clamp(bb+j); img.data[i+3]=255;   // alpha 交给 CSS，这里恒 255
  }
  ctx.putImageData(img,0,0);
  return { canvas:c, ctx, data:img.data };
}

// 逐通道标准差：噪点强度的客观度量
function stdOf(data) {
  const sums=[0,0,0], sq=[0,0,0];
  const n = data.length/4;
  for (let i=0;i<data.length;i+=4) {
    for (let k=0;k<3;k++) { sums[k]+=data[i+k]; sq[k]+=data[i+k]*data[i+k]; }
  }
  return sums.map((s,k)=>Math.sqrt(sq[k]/n - (s/n)*(s/n)));
}

// 平均绝对误差
function mae(a,b) {
  let s=0;
  for (let i=0;i<a.length;i+=4) { s+=Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]); }
  return s/(a.length/4*3);
}

async function decodeToData(url) {
  const im = new Image();
  im.src = url;
  await im.decode();
  const c = document.createElement('canvas'); c.width=c.height=SIZE;
  const ctx = c.getContext('2d', { willReadFrequently:true });
  ctx.drawImage(im,0,0);
  return ctx.getImageData(0,0,SIZE,SIZE).data;
}

(async () => {
  const src = makeNoise();
  const refStd = stdOf(src.data);
  const out = { refStd: refStd.map(v=>+v.toFixed(3)), cases: [] };

  const variants = [
    ['png',        'image/png',  undefined],
    ['webp-lossless','image/webp', 1.0],
    ['webp-q0.95', 'image/webp', 0.95],
    ['webp-q0.9',  'image/webp', 0.9],
    ['webp-q0.8',  'image/webp', 0.8],
    ['webp-q0.7',  'image/webp', 0.7],
    ['webp-q0.5',  'image/webp', 0.5],
  ];

  for (const [name, mime, q] of variants) {
    // 编码耗时：连测 3 次取中位，避开首次冷启动
    const times = [];
    let url = '';
    for (let r=0;r<3;r++) {
      const t = performance.now();
      url = q === undefined ? src.canvas.toDataURL(mime) : src.canvas.toDataURL(mime, q);
      times.push(performance.now()-t);
    }
    times.sort((a,b)=>a-b);
    const encMs = times[1];
    const got = await decodeToData(url);
    const gotStd = stdOf(got);
    out.cases.push({
      name,
      encMs: +encMs.toFixed(2),
      bytes: url.length,
      std: gotStd.map(v=>+v.toFixed(3)),
      // 保真率：解码后噪点强度 / 原始噪点强度
      fidelity: +(gotStd[0]/refStd[0]).toFixed(4),
      mae: +mae(src.data, got).toFixed(3),
      isWebp: url.startsWith('data:image/webp'),
    });
  }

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
    serve = subprocess.Popen([sys.executable, os.path.join(CANARY, "serve.py"), "p38"],
                             cwd=CANARY, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(1.2)
    mb = subprocess.Popen([MB, f"http://127.0.0.1:{PORT}/p38-codec.html"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    rf = os.path.join(CANARY, "p38-result.json")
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
        print("!! 超时", file=sys.stderr); return 1

    d = json.load(open(rf, encoding="utf-8"))
    print("原始噪点标准差(逐通道):", d["refStd"])
    print(f"\n{'格式':16s} {'编码ms':>8s} {'字节':>9s} {'保真率':>8s} {'MAE':>7s}  真WebP")
    for c in d["cases"]:
        print(f"{c['name']:16s} {c['encMs']:8.2f} {c['bytes']:9d} "
              f"{c['fidelity']:8.4f} {c['mae']:7.3f}  {c['isWebp']}")

    print("\n===== 判读 =====")
    png = next(c for c in d["cases"] if c["name"] == "png")
    for c in d["cases"]:
        if c["name"] == "png":
            continue
        speedup = png["encMs"] / c["encMs"] if c["encMs"] > 0 else 0
        verdict = "✅ 保真" if c["fidelity"] >= 0.98 else ("⚠ 轻微衰减" if c["fidelity"] >= 0.9 else "❌ 噪点被抹平")
        print(f"{c['name']:16s} 提速 {speedup:5.1f}×  保真 {c['fidelity']:.4f}  {verdict}")
    return 0


if __name__ == "__main__":
    sys.exit(main())