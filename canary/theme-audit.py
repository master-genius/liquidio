#!/usr/bin/env python3
"""暗色主题审计 / 升级候选生成 / 精确落地。

为什么需要它：主题「陈旧感」是审美判断，但**根因是可量化的**。
首轮审计（25 套暗色）实测结论：
  · 对比度不是问题 —— ANSI 最低对比度全部落在 4.50~4.53（此前已归一过）
  · 真正的病灶是「明亮档失效」：12 套的 bright 与普通档亮度差 ΔL ≤ 0，
    其中 10 套完全同色（ΔL=0）。终端里 ls 目录名、git 分支色靠 bright 区分，
    两档同色等于丢了一层语义 —— 这才是「看着旧」的技术根源。
  · 次要病灶是灰败：6 套 ANSI 平均饱和度仅 35~47%。

升级规则（用户裁定 Q1=B / Q2=B / Q3=A）：
  1. 饱和度 +15pp，上限 78%（已 ≥78% 的不动，避免把 Dracula 推成荧光）
  2. 仅 LiquidIO 默认背景微调（更深更通透），其余背景一律不动
  3. 7 套已健康的（饱和 ≥74% 且 ΔL ≥5.5）整套不动
  4. bright 档必须比普通档亮 ≥4 个 L 点（恢复层次）
  5. fg 对比度 <8.5 的提亮到达标（文字清晰）

四项硬约束（每套逐色校验，任一不过即拒绝落地）：
  · 16 个 ANSI 色对比度 ≥ 4.5
  · 前景对比度 ≥ 7.0
  · 每个彩色 bright 与普通 ΔL ≥ 4
  · 色相偏移 ≤ 8°（保住主题识别度：Nord 还是 Nord）

用法：
  python3 canary/theme-audit.py audit     # 现状指标
  python3 canary/theme-audit.py propose   # 改前改后对照 + 约束校验
  python3 canary/theme-audit.py apply     # 精确替换色值（只动色值字符串）
"""
import colorsys
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
THEMES = os.path.join(ROOT, "src/themes.ts")

NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]
CHROMA = [1, 2, 3, 4, 5, 6]  # red..cyan 在 ansi 数组中的下标

# Q3=A：已健康的主题整套不动。
# ⚠ 判据必须是**逐色** ΔL 而非均值：首轮用均值 ≥5.5 判定，漏掉了
#   night-owl（red/green/blue/magenta 四色 ΔL=0）、cobalt2（四色 ΔL 为负）、
#   sweet（red ΔL=3.1）—— 均值被其他色拉高，掩盖了个别失效色。
#   这三套已移出本集合，按同一根因（明亮档失效）一并修。
UNTOUCHED = {
    "dracula", "github-dark", "sweet-mars", "sweet-grape",
}

SAT_STEP = 15.0   # Q1=B
SAT_CAP = 78.0
DL_TARGET = 8.0   # bright 目标增量（约束下限 4）
DL_MIN = 4.0
CR_ANSI_MIN = 4.5
CR_FG_MIN = 7.0
CR_FG_TARGET = 8.5
HUE_MAX_SHIFT = 8.0

# Q2=B：仅默认主题背景更深更通透。
# #10151c = HSL(215, 27%, 9.0%) → #0b1017 = HSL(215, 35%, 6.7%)
# 色相不变、深度 +2.3pt、饱和 +8pt，对比度随之普遍抬升。
DEFAULT_BG = {"dark": "#0b1017"}


def hex2rgb(h):
    h = h.lstrip("#")[:6]
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def rgb2hex(r, g, b):
    f = lambda v: max(0, min(255, round(v)))
    return "#%02x%02x%02x" % (f(r), f(g), f(b))


def to_hsl(h):
    r, g, b = [v / 255 for v in hex2rgb(h)]
    hh, ll, ss = colorsys.rgb_to_hls(r, g, b)
    return hh * 360, ss * 100, ll * 100


def from_hsl(h, s, l):
    r, g, b = colorsys.hls_to_rgb((h % 360) / 360, max(0, min(100, l)) / 100,
                                 max(0, min(100, s)) / 100)
    return rgb2hex(r * 255, g * 255, b * 255)


def lum(h):
    c = []
    for v in hex2rgb(h):
        v /= 255
        c.append(v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def cr(a, b):
    la, lb = lum(a), lum(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def hue_shift(a, b):
    d = abs(to_hsl(a)[0] - to_hsl(b)[0]) % 360
    return min(d, 360 - d)


def parse_dark():
    s = open(THEMES, encoding="utf-8").read()
    i = s.index("const DARK")
    j = s.index("const LIGHT")
    blk = s[i:j]
    pat = re.compile(
        r't\("([^"]+)",\s*"([^"]+)",\s*"dark",\s*"(#[0-9a-fA-F]{6})",'
        r'\s*"(#[0-9a-fA-F]{6})",\s*"(#[0-9a-fA-F]{6})",'
        r'\s*"(#[0-9a-fA-F]{8})",\s*\[(.*?)\]\)', re.S)
    out = []
    for m in pat.finditer(blk):
        tid, name, fg, bg, cur, sel, ans = m.groups()
        cols = re.findall(r"#[0-9a-fA-F]{6}", ans)
        assert len(cols) == 16, f"{tid}: ansi 数 {len(cols)} != 16"
        out.append(dict(id=tid, name=name, fg=fg, bg=bg, cursor=cur,
                        sel=sel, ansi=cols, span=(i + m.start(), i + m.end())))
    return out


def metrics(t):
    bg, fg, a = t["bg"], t["fg"], t["ansi"]
    ac = [cr(c, bg) for c in a]
    sat = [to_hsl(a[k])[1] for k in CHROMA]
    dl = [to_hsl(a[k + 8])[2] - to_hsl(a[k])[2] for k in CHROMA]
    return dict(fg_cr=cr(fg, bg), ansi_min=min(ac),
                sat_avg=sum(sat) / len(sat), dl_avg=sum(dl) / len(dl),
                dl_min=min(dl), ac=ac, sat=sat, dl=dl)


def raise_l_for_cr(color, bg, target):
    """保持色相/饱和，提亮度直到对比度达标（暗底上提亮即增对比）。"""
    h, s, l = to_hsl(color)
    for _ in range(200):
        if cr(from_hsl(h, s, l), bg) >= target:
            break
        l += 0.5
        if l >= 97:
            break
    return from_hsl(h, s, l)


def propose(t):
    """生成升级候选。返回新 theme dict（不动 cursor/selection/id/name）。"""
    tid = t["id"]
    if tid in UNTOUCHED:
        return dict(t), []
    notes = []
    bg = DEFAULT_BG.get(tid, t["bg"])
    if bg != t["bg"]:
        notes.append(f"bg {t['bg']}→{bg}（更深更通透）")
    fg = t["fg"]
    if cr(fg, bg) < CR_FG_TARGET:
        new_fg = raise_l_for_cr(fg, bg, CR_FG_TARGET)
        notes.append(f"fg 提亮 {fg}→{new_fg}（对比 {cr(fg,bg):.2f}→{cr(new_fg,bg):.2f}）")
        fg = new_fg

    a = list(t["ansi"])
    # 普通档彩色：提饱和（色相锁死），再保对比度。
    # ⚠ HSL 提饱和会压低感知亮度（同一 L 下更「浓」也更「暗」），
    #   故提饱和后必须把对比度补回原值，否则违反「不降低既有对比度」。
    for k in CHROMA:
        h, s, l = to_hsl(a[k])
        ns = min(s + SAT_STEP, SAT_CAP) if s < SAT_CAP else s
        cand = from_hsl(h, ns, l)
        floor = max(CR_ANSI_MIN, cr(t["ansi"][k], t["bg"]))
        if cr(cand, bg) < floor:
            cand = raise_l_for_cr(cand, bg, floor)
        a[k] = cand
    # 灰阶 black：保持中性，仅保对比度（它是次要文字色）
    if cr(a[0], bg) < CR_ANSI_MIN:
        a[0] = raise_l_for_cr(a[0], bg, CR_ANSI_MIN)
    # white：贴近前景，保对比度
    if cr(a[7], bg) < CR_ANSI_MIN:
        a[7] = raise_l_for_cr(a[7], bg, CR_ANSI_MIN)

    # bright 档：以新普通档为基准抬亮度，恢复层次。
    # ⚠ 基准必须取 max(新普通档, 原 bright 档)：提饱和会压低 HSL 亮度，
    #   若只以新普通档为基准，原本更亮的 bright 会被算成「达标」却实际变暗
    #   （首轮实测 white+ 15.90→15.00 就是这么来的）。
    for k in CHROMA:
        h, s, l = to_hsl(a[k])
        # ⚠ 色相必须锁定**原 bright 自己的色相**，不能继承新普通档：
        #   普通档提饱和时 HSL 往返舍入会让 H 漂移几度，继承过来会把偏移放大
        #   （首轮实测 green+ 漂 16°、blue+ 漂 21°）。bright 只该变亮，不该变色。
        oh, os_, old_l = to_hsl(t["ansi"][k + 8])
        base = max(l, old_l)
        nl = min(base + DL_TARGET, 94.0)
        if nl - l < DL_MIN:
            nl = min(l + DL_MIN, 97.0)
        cand = from_hsl(oh, max(os_, s), nl)
        if cr(cand, bg) < CR_ANSI_MIN:
            cand = raise_l_for_cr(cand, bg, CR_ANSI_MIN)
        # 不得比原 bright 更暗（对比度守恒）
        if cr(cand, bg) < cr(t["ansi"][k + 8], t["bg"]) - 0.02:
            cand = raise_l_for_cr(cand, bg, cr(t["ansi"][k + 8], t["bg"]))
        a[k + 8] = cand
    # bright black：锁定原色相，保持中性灰阶，抬亮度
    hb, sb, lb = to_hsl(a[0])
    ohb, osb, old_lb = to_hsl(t["ansi"][8])
    a[8] = from_hsl(ohb, osb, min(max(lb, old_lb) + DL_TARGET, 92.0))
    if cr(a[8], bg) < CR_ANSI_MIN:
        a[8] = raise_l_for_cr(a[8], bg, CR_ANSI_MIN)
    # bright white：锁定原色相；取「原 bright white」与「新 white+4」的更亮者，
    # 保证既不低于原值、又与 white 拉开层次
    hw, sw, lw = to_hsl(a[7])
    ohw, osw, old_lw = to_hsl(t["ansi"][15])
    # ⚠ 原 bright white 已是纯白（L≥99）时**原样保留**：纯白不可能更亮，
    #   任何「提亮」公式配上 <100 的上限都只会把它压暗（实测 #ffffff→#fbfbfb，
    #   对比 14.00→13.53）。此时层次由 white 侧保证，不动 bright white。
    if old_lw >= 99.0:
        a[15] = t["ansi"][15]
    else:
        a[15] = from_hsl(ohw, osw, min(max(lw + 4.0, old_lw, 90.0), 99.0))
        old_cr15 = cr(t["ansi"][15], t["bg"])
        if cr(a[15], bg) < old_cr15 - 0.02:
            a[15] = raise_l_for_cr(a[15], bg, old_cr15)

    new = dict(t, fg=fg, bg=bg, ansi=a)
    return new, notes


def check(old, new):
    """四项硬约束 + 不得降低既有对比度。返回失败列表。"""
    fails = []
    m = metrics(new)
    if m["ansi_min"] < CR_ANSI_MIN - 0.005:
        worst = NAMES[[i % 8 for i in range(16)][m["ac"].index(min(m["ac"]))]]
        fails.append(f"ANSI 最低对比 {m['ansi_min']:.2f} < 4.5")
    if m["fg_cr"] < CR_FG_MIN:
        fails.append(f"前景对比 {m['fg_cr']:.2f} < 7.0")
    for idx, k in enumerate(CHROMA):
        if m["dl"][idx] < DL_MIN - 0.05:
            fails.append(f"bright{NAMES[k]} ΔL={m['dl'][idx]:.1f} < 4")
    for k in range(16):
        if old["ansi"][k] != new["ansi"][k]:
            # ⚠ 近中性色（饱和 <8%）的色相是数值噪声：灰阶 black/white 的
            #   H 分量随舍入乱跳，拿它判「偏移 180°」是伪报警。只对彩色校验。
            so = to_hsl(old["ansi"][k])[1]
            sn = to_hsl(new["ansi"][k])[1]
            lo = to_hsl(old["ansi"][k])[2]
            ln = to_hsl(new["ansi"][k])[2]
            # 近中性（饱和 <8%）或近白（L >88%）时色相不可辨，H 分量是数值噪声。
            if (so < 8.0 and sn < 8.0) or (lo > 88.0 and ln > 88.0):
                continue
            if hue_shift(old["ansi"][k], new["ansi"][k]) > HUE_MAX_SHIFT:
                fails.append(f"{NAMES[k%8]}{'+' if k>=8 else ''} 色相偏移 "
                             f"{hue_shift(old['ansi'][k], new['ansi'][k]):.1f}° > 8")
    # 不得降低任何一色的对比度（相对各自背景）
    for k in range(16):
        o = cr(old["ansi"][k], old["bg"])
        n = cr(new["ansi"][k], new["bg"])
        if n < o - 0.02:
            fails.append(f"{NAMES[k%8]}{'+' if k>=8 else ''} 对比下降 {o:.2f}→{n:.2f}")
    return fails


def cmd_audit():
    ts = parse_dark()
    print(f"{'id':20s} {'fg对比':>7s} {'ANSI最低':>8s} {'饱和均值':>8s} {'ΔL均值':>7s} {'ΔL最小':>7s}  状态")
    for t in ts:
        m = metrics(t)
        tag = "不动" if t["id"] in UNTOUCHED else ("修ΔL" if m["dl_min"] < DL_MIN else "提饱和")
        print(f"{t['id']:20s} {m['fg_cr']:7.2f} {m['ansi_min']:8.2f} "
              f"{m['sat_avg']:7.0f}% {m['dl_avg']:7.1f} {m['dl_min']:7.1f}  {tag}")
    print(f"\n共 {len(ts)} 套；不动 {len(UNTOUCHED)} 套")


def cmd_propose():
    ts = parse_dark()
    allfail = []
    print(f"{'id':20s} {'fg对比':>13s} {'ANSI最低':>13s} {'饱和均值':>12s} {'ΔL最小':>12s}")
    for t in ts:
        new, notes = propose(t)
        mo, mn = metrics(t), metrics(new)
        if t["id"] in UNTOUCHED:
            print(f"{t['id']:20s} {'—':>13s} {'—':>13s} {'—':>12s} {'—':>12s}  (不动)")
            continue
        f = lambda a, b: f"{a:.2f}→{b:.2f}"
        sat = f"{mo['sat_avg']:.0f}%→{mn['sat_avg']:.0f}%"
        dl = f"{mo['dl_min']:.1f}→{mn['dl_min']:.1f}"
        print(f"{t['id']:20s} {f(mo['fg_cr'],mn['fg_cr']):>13s} "
              f"{f(mo['ansi_min'],mn['ansi_min']):>13s} "
              f"{sat:>12s} {dl:>12s}")
        fails = check(t, new)
        if fails:
            allfail.append((t["id"], fails))
    print()
    if allfail:
        print("===== 约束失败 =====")
        for tid, fs in allfail:
            print(f"  {tid}:")
            for x in fs:
                print("    -", x)
        return 1
    print("===== 四项硬约束全部通过（含「不降低任何既有对比度」）=====")
    return 0


def cmd_apply():
    ts = parse_dark()
    s = open(THEMES, encoding="utf-8").read()
    changed = 0
    for t in ts:
        new, _ = propose(t)
        if t["id"] in UNTOUCHED:
            continue
        fails = check(t, new)
        if fails:
            print(f"拒绝落地 {t['id']}: {fails}", file=sys.stderr)
            return 1
    # ⚠ 必须按**位置**重写，不能按值 replace：同一色值常在 fg/cursor/ansi 中
    #   重复出现（如 tokyo-night 的 #7aa2f7 同时是 cursor、blue、brightBlue），
    #   逐个 replace(...,1) 会让先写入的新值被后续替换命中，造成整段错位。
    #   做法：对每个 t(...) 段，用正则定位第 3/4 个参数（fg/bg）与数组内 16 个
    #   色值的**字符区间**，从后往前按区间替换。
    for t in sorted(ts, key=lambda x: -x["span"][0]):
        if t["id"] in UNTOUCHED:
            continue
        new, _ = propose(t)
        a, b = t["span"]
        seg = s[a:b]
        # 段内所有 #rrggbb 字面量的位置（selection 是 8 位，不会被此模式匹配）
        spans = [(m.start(), m.end(), m.group(0))
                 for m in re.finditer(r"#[0-9a-fA-F]{6}\b", seg)]
        # 顺序：fg, bg, cursor, ansi[0..15]
        expect = [t["fg"], t["bg"], t["cursor"]] + t["ansi"]
        assert len(spans) == len(expect), f"{t['id']}: 色值数 {len(spans)} != {len(expect)}"
        assert [x[2] for x in spans] == expect, f"{t['id']}: 色值顺序不符"
        targets = [new["fg"], new["bg"], t["cursor"]] + new["ansi"]
        for (st, en, _), nv in sorted(zip(spans, targets), key=lambda x: -x[0][0]):
            seg = seg[:st] + nv + seg[en:]
        s = s[:a] + seg + s[b:]
        changed += 1
    open(THEMES, "w", encoding="utf-8").write(s)
    print(f"已落地 {changed} 套主题（{len(UNTOUCHED)} 套按裁定不动）")
    return 0


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "audit"
    sys.exit({"audit": cmd_audit, "propose": cmd_propose, "apply": cmd_apply}[cmd]() or 0)