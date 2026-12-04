#!/usr/bin/env python3
"""lit-mountain 云层噪声烘焙器（WebKit 自烘 + 垂直裁切）。

## 为什么必须用 WebKit 烘，而不是 ImageMagick

P24 实测：同一组 feTurbulence 参数在 rsvg/inkscape 与 WebKitGTK 下，
19.23% 的通道值不同（最大差 255）。feTurbulence 虽是 W3C 算法，但各实现
的噪声基函数与量化细节并不一致。所以**用哪个引擎烘，就得用哪个引擎验证**。

## 为什么垂直裁切（P27 实测依据）

每层的 rect 是 1920×1562 级别，但经 mask 之后**可见像素只占 3.7%~6.0%**，
包围盒占 5.2%~14%。也就是说 86%~95% 的噪声算完就被 mask 丢掉了。

- **横向不能裁**：平铺单元是 1920，靠 4 份镜像 <use> 覆盖 7680 跨度；
  横向裁短会在平铺接缝处露出空白。
- **纵向可以裁**：云只占一条水平带，且纵向不平铺。

裁切后每层高度从 1562 降到 ~219，图片面积降到 14%，体积和 GPU 采样量同步下降。

## 用法

    python3 canary/bake-lit-mountain.py            # 生成并替换 svgs/lit-mountain.svg
    python3 canary/bake-lit-mountain.py --check    # 只烘焙出瓦片，不改 SVG
"""
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(ROOT)
# 输入：原始矢量版（含 feTurbulence）；输出：烘焙版（内联裁切后的 WebP）
SVG_SRC = os.path.join(REPO, "svgs-src", "lit-mountain.vector.svg")
SVG_OUT = os.path.join(REPO, "svgs", "lit-mountain.svg")
OUTDIR = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/bake-tiles"  # 中间产物，不留在仓库（图片已内联进 SVG）
WORK = "/tmp/voidloom-1000/_wy_wdata-wy-liquidio/bake"
PORT = 8973
MB = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser"


def parse_clouds(svg_text):
    """提取 8 个 cfN 的滤镜参数、rect 几何、以及 mask 的可见包围盒（已换到 local 坐标）。

    ## 坐标换算是这里唯一的坑（踩过）

    P27 量出的 bbox 在**画布坐标**（mask 用 maskUnits="userSpaceOnUse"，
    其坐标系是引用它的那个 g 的坐标系，不是 rect 内部的坐标系）。
    而 rect 自带 transform="translate(0 -633.2)" 这类位移。

    烘图时裁的是 **rect 本地坐标**里的区域，所以要换算：
        local = canvas - dy

    首次实现漏了这一步，直接把画布 y 当本地 y 用，结果裁到了完全错误的一条带，
    mask 一裁 —— 云整片消失（只有月亮和星星留下）。这个错误在均值指标上
    只表现为 0.37 的偏差，极易被忽略，必须靠看图或逐像素结构分析才能发现。
    """
    bboxes = {}
    bbox_file = os.path.join(ROOT, "p27-bboxes.json")
    if os.path.exists(bbox_file):
        with open(bbox_file, encoding="utf-8") as f:
            for k, v in json.load(f).items():
                b = v.get("bbox") or {}
                if b and not b.get("empty"):
                    bboxes[k] = b

    out = []
    for i in range(8):
        fid = f"cf{i}"
        fm = re.search(
            r'<filter id="%s"[^>]*>(.*?)</filter>' % fid, svg_text, re.S
        )
        rm = re.search(r'<g id="cu%d"><rect([^>]*)/></g>' % i, svg_text, re.S)
        if not fm or not rm:
            raise SystemExit(f"解析 {fid} 失败：SVG 结构已变化，请先核对")

        def attr(name, text, default=None):
            m = re.search(r'%s="([^"]*)"' % name, text)
            return m.group(1) if m else default

        body = fm.group(1)
        turb = re.search(r"<feTurbulence([^>]*)/>", body)
        cm = re.search(r"<feColorMatrix([^>]*)/>", body)
        if not turb or not cm:
            raise SystemExit(f"{fid} 缺少 feTurbulence 或 feColorMatrix")

        rect = rm.group(1)
        full_w = float(attr("width", rect))
        full_h = float(attr("height", rect))

        # 解析 rect 自身的 transform（只支持纯 translate，遇到别的直接报错）
        tr = attr("transform", rect, "")
        dx = dy = 0.0
        if tr.strip():
            mt = re.match(r"\s*translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)\s*$", tr)
            if not mt:
                raise SystemExit(f"cu{i} 的 transform 非纯 translate：{tr!r}")
            dx, dy = float(mt.group(1)), float(mt.group(2))

        b = bboxes.get(f"cm{i}")
        if b:
            # canvas → local
            crop_x = float(b["x"]) - dx
            crop_y = float(b["y"]) - dy
            crop_w = float(b["w"])
            crop_h = float(b["h"])
        else:
            crop_x, crop_y, crop_w, crop_h = 0.0, 0.0, full_w, full_h

        # 横向裁切会破坏镜像平铺：每份 <use> 都是一个完整平铺单元，
        # tile 必须覆盖单元全宽，否则相邻份之间露出空缝。
        # 故默认只裁纵向（纵向不平铺，安全）。
        allow_crop_x = False
        if not allow_crop_x:
            crop_x, crop_w = 0.0, full_w

        # 夹到 rect 范围内，防止测量误差把裁切区推出边界
        crop_x = max(0.0, min(crop_x, full_w - 1))
        crop_y = max(0.0, min(crop_y, full_h - 1))
        crop_w = min(crop_w, full_w - crop_x)
        crop_h = min(crop_h, full_h - crop_y)

        out.append({
            "id": fid,
            "base_freq": attr("baseFrequency", turb.group(1)),
            "octaves": attr("numOctaves", turb.group(1)),
            "seed": attr("seed", turb.group(1)),
            "matrix": attr("values", cm.group(1)),
            "full_w": full_w,
            "full_h": full_h,
            "crop_x": crop_x,
            "crop_w": crop_w,
            "crop_y": crop_y,
            "crop_h": crop_h,
            "dx": dx,
            "dy": dy,
            # 横向裁切会破坏镜像平铺（tile 必须覆盖整个平铺单元宽度），
            # 故默认只做纵向裁切；置 True 需另做平铺逻辑改造。
            "allow_crop_x": False,
        })
    return out


def build_page(clouds):
    """生成烘焙页：逐个渲染滤镜并回传 PNG（base64）。"""
    tasks = []
    for c in clouds:
        # 渲染整块 rect（保证噪声相位与原来完全一致），
        # 只在导出时裁掉纵向的空白段 —— 裁切不改变噪声坐标。
        tasks.append({
            "id": c["id"],
            "full_w": c["full_w"],
            "full_h": c["full_h"],
            "crop_x": c["crop_x"],
            "crop_w": c["crop_w"],
            "crop_y": c["crop_y"],
            "crop_h": c["crop_h"],
            "svg": (
                f'<svg xmlns="http://www.w3.org/2000/svg" width="{c["full_w"]:g}" height="{c["full_h"]:g}">'
                f'<defs><filter id="t" x="0%" y="0%" width="100%" height="100%">'
                f'<feTurbulence type="fractalNoise" baseFrequency="{c["base_freq"]}"'
                f' numOctaves="{c["octaves"]}" seed="{c["seed"]}" result="n"/>'
                f'<feColorMatrix in="n" type="matrix" values="{c["matrix"]}"/>'
                f"</filter></defs>"
                f'<rect x="0" y="0" width="{c["full_w"]:g}" height="{c["full_h"]:g}" filter="url(#t)"/>'
                f"</svg>"
            ),
        })

    body = f"""
const TASKS = {json.dumps(tasks)};
const out = {{}};
const notes = [];

function whenReady(fn) {{
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", fn, {{ once: true }});
  else fn();
}}

// 单张渲染：滤镜 SVG → canvas → PNG base64
// 关键点：canvas 必须与 rect 同尺寸，否则 feTurbulence 的像素网格会错位
function renderOne(t) {{
  return new Promise((resolve, reject) => {{
    const img = new Image();
    img.onload = () => {{
      try {{
        const W = t.full_w, H = t.full_h;
        const c = document.createElement("canvas");
        c.width = W; c.height = H;
        const g = c.getContext("2d");
        g.clearRect(0, 0, W, H);
        g.drawImage(img, 0, 0, W, H);

        // 裁切：另开一张 canvas，把 [crop_x, crop_y] 起、crop_w×crop_h 的块搬过去。
        // 必须在**完整渲染之后**裁 —— 只渲染裁切区会让噪声相位错位。
        const cw = Math.max(1, Math.round(t.crop_w));
        const ch = Math.max(1, Math.round(t.crop_h));
        const cx = Math.round(t.crop_x);
        const cy = Math.round(t.crop_y);
        const out = document.createElement("canvas");
        out.width = cw; out.height = ch;
        const og = out.getContext("2d");
        og.clearRect(0, 0, cw, ch);
        og.drawImage(c, cx, cy, cw, ch, 0, 0, cw, ch);

        // PNG 无损：后续再由 ImageMagick 转 WebP q90
        resolve({{ png: out.toDataURL("image/png").split(",")[1], w: cw, h: ch }});
      }} catch (e) {{ reject(e); }}
    }};
    img.onerror = () => reject(new Error("decode fail: " + t.id));
    // 这些 SVG 只含 ASCII（参数与标签），btoa 可直接用
    img.src = "data:image/svg+xml;base64," + btoa(t.svg);
  }});
}}

whenReady(async () => {{
  for (const t of TASKS) {{
    const t0 = performance.now();
    const r = await renderOne(t);
    out[t.id] = r;
    notes.push(t.id + " 渲染 " + t.full_w + "x" + t.full_h +
               " 裁到 " + r.w + "x" + r.h + "  " + Math.round(performance.now() - t0) + "ms");
  }}
  fetch("/probe-result.json", {{
    method: "POST",
    body: JSON.stringify({{ ok: true, q: out, notes }}),
  }});
}}).catch((e) => {{
  fetch("/probe-result.json", {{
    method: "POST",
    body: JSON.stringify({{ ok: false, q: out, notes: notes.concat(["异常: " + e]) }}),
  }});
}});
"""
    html = (
        '<!doctype html><meta charset="utf-8"><title>bake</title>'
        f"<script>{body}</script>"
    )
    path = os.path.join(ROOT, "bake-page.html")
    with open(path, "w", encoding="utf-8") as f:
        f.write(html)
    return path


def run_bake(page_path, result_path):
    """起本地服务 + MiniBrowser，取回烘焙到的 PNG。

    serve.py 以「自身所在目录」为静态根，我们把生成页直接放进 canary/，
    结果文件也落 canary/ —— 两边同目录，避免路径不一致导致 404。
    """
    if os.path.exists(result_path):
        os.remove(result_path)

    srv = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "serve.py"), "bake"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)
    env = dict(os.environ, DISPLAY=os.environ.get("DISPLAY", ":1"), GDK_BACKEND="x11")
    name = os.path.basename(page_path)
    mb = subprocess.Popen(
        [MB, f"http://127.0.0.1:8971/{name}"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(180):
            if os.path.exists(result_path):
                break
            time.sleep(1)
        if not os.path.exists(result_path):
            raise SystemExit("烘焙超时：未收到 WebKit 回传结果")
        with open(result_path, encoding="utf-8") as f:
            data = json.load(f)
        if not data.get("ok"):
            raise SystemExit(f"烘焙失败: {data.get('notes')}")
        return data["q"], data.get("notes", [])
    finally:
        mb.terminate()
        srv.terminate()
        time.sleep(0.3)
        for p in (mb, srv):
            try:
                p.kill()
            except Exception:
                pass
        if os.path.exists(result_path):
            os.remove(result_path)


def splice(svg_text, clouds, embeds, geo):
    """把每个 cuN 里的 <rect filter=...> 换成内联的 <image href="data:...">。

    保留 transform（决定这块噪声贴在画布哪一位置）。

    裁切补偿：图片只含原 rect 的纵向 [crop_y, crop_y+crop_h) 这段，
    所以 image 的 y 要加上 crop_y、height 用 crop_h —— 否则云会整体上移。

    ⚠ 必须**内联**成 data: URI，不能用外部文件引用：
      产品侧壁纸是 `data:image/svg+xml;base64,<svg>` 这样加载的
      （src/wallpaper.ts 的 readFileBase64 → data URL），
      在这种上下文里相对路径 href="clouds/cf0.webp" 无从解析，
      结果就是云层整片消失。单文件自包含是唯一可靠形态。
    """
    for i, c in enumerate(clouds):
        fid = c["id"]
        old = re.search(
            r'<g id="cu%d"><rect([^>]*filter="url\(#%s\)"[^>]*)/></g>' % (i, fid),
            svg_text, re.S,
        )
        if not old:
            raise SystemExit(f"找不到 cu{i} 的 rect，SVG 结构已变")
        attrs = old.group(1)
        tr = re.search(r'transform="([^"]*)"', attrs)
        tr_attr = f' transform="{tr.group(1)}"' if tr else ""
        g = geo[fid]
        # 位置：图片内容来自 rect local 坐标的 (crop_x, crop_y)，
        # 要放回画布就得加上 rect 原本的 translate(dx, dy)。
        # 合成一个纯 translate，避免 transform 列表顺序带来的歧义。
        total_dx = c["dx"] + c["crop_x"]
        total_dy = c["dy"] + c["crop_y"]
        tr_attr = (
            f' transform="translate({total_dx:g} {total_dy:g})"'
            if (total_dx or total_dy) else ""
        )

        new = (
            f'<g id="cu{i}"><image x="0" y="0"'
            f' width="{g["w"]}" height="{g["h"]}"'
            f'{tr_attr} preserveAspectRatio="none" href="{embeds[fid]}"/></g>'
        )
        svg_text = svg_text[:old.start()] + new + svg_text[old.end():]

    # 顺手删掉已无人引用的 cfN 滤镜定义：它们是死代码，留着白占体积
    # （更重要的是避免后来者误以为滤镜还在生效）
    for c in clouds:
        svg_text = re.sub(
            r'<filter id="%s"[^>]*>.*?</filter>' % c["id"],
            "", svg_text, flags=re.S,
        )
    return svg_text


def main():
    check_only = "--check" in sys.argv

    if not os.path.exists(SVG_SRC):
        raise SystemExit(
            f"找不到源文件 {SVG_SRC}"
            "（原始矢量版需在仓库里保留，烘焙从它生成）")
    # 永远从**矢量源**读取：烘焙是幂等的单向变换，不读自己的输出，
    # 否则重跑会把已内联的图片再处理一遍。
    svg_text = open(SVG_SRC, encoding="utf-8").read()
    if "feTurbulence" not in svg_text:
        raise SystemExit(f"{SVG_SRC} 里没有 feTurbulence，看起来不是矢量源")

    clouds = parse_clouds(svg_text)
    print(f"[parse] {len(clouds)} 个云层滤镜")
    for c in clouds:
        print(f"  {c['id']}: {c['full_w']:g}x{c['full_h']:g}"
              f" → 裁 {c['crop_h']:g} (y={c['crop_y']:g})"
              f" freq={c['base_freq']} oct={c['octaves']} seed={c['seed']}")

    os.makedirs(WORK, exist_ok=True)
    os.makedirs(OUTDIR, exist_ok=True)
    page = build_page(clouds)
    result = os.path.join(ROOT, "bake-result.json")

    print("[bake] 启动 WebKit 渲染…")
    pngs, notes = run_bake(page, result)
    for n in notes:
        print("   ", n)

    total = 0
    embeds = {}
    geo = {}
    for c in clouds:
        r = pngs[c["id"]]
        base = os.path.join(OUTDIR, f"{c['id']}")
        with open(base + ".png", "wb") as f:
            f.write(base64.b64decode(r["png"]))
        # WebP q90：噪声图必须走有损。判据不是「像素一致」而是「呈现等价」——
        # 预乘 alpha 后 RMSE ≈ 0.0008（8-bit 下最大差 ~0.2 色阶），肉眼不可见。
        # 无损 PNG 在这里压不动（高频噪声，重压缩命中率 100%），会撑爆安装包。
        webp = base + ".webp"
        subprocess.run(
            ["magick", base + ".png", "-quality", "90",
             "-define", "webp:method=4", webp],
            check=True,
        )
        os.remove(base + ".png")
        data = open(webp, "rb").read()
        total += len(data)
        embeds[c["id"]] = "data:image/webp;base64," + base64.b64encode(data).decode()
        geo[c["id"]] = {"w": r["w"], "h": r["h"]}
        print(f"[out] {webp}  {r['w']}x{r['h']}  {len(data)/1024:.0f} KB")

    print(f"[out] 噪声瓦片合计 {total/1024:.0f} KB")

    if check_only:
        print("[check] --check 模式，不改写 SVG")
        return

    new_svg = splice(svg_text, clouds, embeds, geo)
    with open(SVG_OUT, "w", encoding="utf-8") as f:
        f.write(new_svg)
    print(f"[write] {SVG_OUT}  ({len(svg_text)/1024:.0f} KB → {len(new_svg)/1024:.0f} KB)")
    print(f"[src]   {SVG_SRC}（矢量源，保留供重烘/改参数）")

    remaining = len(re.findall(r"feTurbulence", new_svg))
    print(f"[verify] 剩余 feTurbulence: {remaining}（应只剩 grain / rdGrit / rdGrain2 等静态项）")


if __name__ == "__main__":
    main()