# LiquidIO 改造方案（设计分析稿）

> 状态：**待评审**，功能未开始编码（唯一例外见 §1.4 高光判据，已落进 `themes.ts`）。
> **项目性质（2026-12-02）**：liquidio 是**独立项目**，不再是 hetushell 的分支；
> git 历史已重开（仅 `first` 与 `add actions flow` 两个提交），故本文**所有历史 git 引用**
> （分支 `liquid`、HEAD `be7ecfb`、3.5.1/3.5.2 等版本号）**在本仓均不存在**，应视为
> 撰写当时的 HetuShell 侧记录，不是可复现坐标。当前版本 `0.0.1`。
> 文中「master」一词一律指「改造前的基线行为」，非本仓分支。
> 阶段 1（标识与配置域独立）**已落地**，见 §5 与 §9。
> 本文其余「现状」条目均按代码核实并标注 文件:行，不是按计划记忆写的。

---

## 0. 一句话终态

> 打开应用后不再常驻「标签栏」：tab 概念与数据结构**完全保留**，只是换成顶栏一个网格图标 + 快捷键唤出的**卡片式 tab 选择器**（每张卡片 = 原 tab 标题 + 该 tab 的色块热图）。tab 内部屏幕被一棵**网格布局树**铺满，每个格子要么挂着终端、要么挂着组件（liofile/lioimage/…）、要么是**空的待认领区域**；**左上角的主终端格是该 tab 的主区域，恒占宽高各 ≥50%**，且**同一 tab 内同类组件不重复出现**；组件含文件面板（升级为可写文件管理器）、待办、系统负载、资讯订阅；顶部有一层更实但仍透出的玻璃菜单。背景默认由**算法生成**（分形/超公式等，不内置图片，随主题配色）；
> 材料严格按 Apple 分层：**导航层才是玻璃**（顶栏/浮层/菜单/弹窗，含真折射 lensing），
> **内容层不做玻璃**（终端/列表/图表用薄填充透出壁纸），禁止玻璃叠玻璃（§1.3）。

与改造前基线的关系：**后端能力全量继承，前端 UI 主干分叉**。`src-tauri/src/ssh/*`、`local.rs` 的 SSH/PTY/传输栈与 `ipc.ts` 现有 48 条命令语义不动；
本次唯一新增命令面是文件面板的写操作（§4.6.1，+6 条 `fs_*`），因为现状后端**完全没有文件系统写能力**。

---

## 1. 视觉方案（2026-12-02 重做）：对齐 Apple 原始定义 + 程序生成壁纸

> 用户反馈：「总觉得你没有参考真正的 Apple 的效果实现，导致总是强光线出来」
> 「若是用户不选择图片，初始或默认如何处理…采用分形算法、数学公式算法等各种方式生成经典图形」

本节据 **Apple WWDC25 官方原文**（`developer.apple.com/videos/play/wwdc2025/219/`，Meet Liquid Glass）
重做。原文引句在下文以 `>` 标出，均来自该页 Transcript，非二手博客、非推测。

### 1.1 ✅ 「强光线」的根因：把高光做成了描边

Apple 对高光的定义：

> Light sources inside of this environment shine on the material producing highlights that
> **respond to geometry** just as you'd expect... these lights move in space, causing light to
> **travel around the material, defining its silhouette**.

> This lets the resting state stay **visually quiet**, while it comes to life on touch.

**修复前的实际实现**（`styles.css` 旧 277-286 行 + `themes.ts` 旧 470 行，暗色 `--mat-hi = 0.26`；
该实现已在 **v3.5.2 修复**，当前代码是斜向偏移的 inset 阴影、`--mat-hi = 0.09`，见 §1.4 新判据）：

| 距顶边 | alpha 计算 | alpha | 实测亮度（代码注释里的读数） |
|---|---|---|---|
| 1px | 0.26 × **1.90** | **0.494** | **173** |
| 2px | 0.26 × 1.00 | 0.260 | 63 |
| 4px | 0.26 × 0.70 | 0.182 | 32 |
| 8px | 0.26 × 0.46 | 0.120 | 19（= 底色，收敛） |

**底色 19 → 峰值 173 = 9.1 倍，相邻 1 像素掉 110。** 这不是「光在曲面上反射」，是**一条白色描边**
（Mach band 效应还会让人眼觉得更刺眼）。物理对应物是抛光金属倒角 / 塑料分模线，不是玻璃。

三处偏差，指向同一个错误 —— **把「响应几何的光」当成了「固定位置的线」**：

| # | Apple | 我们 | 后果 |
|---|---|---|---|
| 1 | 强度随法线与光源夹角变化 ⇒ **圆角处法线连续旋转，那里最亮**；直边中段弱 | 四条直边各一个**恒定**强度，圆角只是被 `border-radius` 裁掉 | 恰好做反：亮在直边、灭在圆角 |
| 2 | 「从内部发光」是 **on interaction**、`starting right under your fingertips` | 曾做成常驻中央光晕（已移除，对的），**但没补瞬态版本** | 只剩边缘静态硬线扛全部质感 |
| 3 | 软过渡（曲面） | 1px 硬线 + 三档柔带，实测 **82% 能量集中在第 1 像素** | 柔带没起作用，等于纯描边 |

**更根本的一条**：Apple 说 Liquid Glass 的自我定义方式是 **Lensing**，而非散射：

> The primary way Liquid Glass visually defines itself is through something called **Lensing**.
> Whereas previous materials **scattered** light, this new set of materials dynamically
> **bends, shapes, and concentrates** light in real time.

我们的 `blur(25px) + saturate(1.9)` 正是「previous materials」（iOS 7 毛玻璃）的做法。
**质感缺的不是光更亮，而是折射。** 高光被迫承担了本该由折射承担的全部表现力，于是只能越调越亮 ——
这就是「总是强光线」的机制性解释。

### 1.2 ✅ 破局：自绘壁纸让**真折射**可行（推翻我上一版的悲观结论）

上一版结论是「WebKitGTK 静默丢弃 `backdrop-filter: url(#svgFilter)`，真 lensing 做不到」。
该结论**在「背后是未知 DOM 内容」的前提下成立**，而**程序生成壁纸恰好推翻了前提**：

> 壁纸是我们自己算出来的 ⇒ 手里有它的每一个像素 ⇒ 不需要 backdrop-filter，
> 可以直接按位移场重采样壁纸，得到**真正的边缘弯曲**。

实现路径（绕开 SVG 滤镜限制）：

```
位移场 = 圆角矩形的 SDF（signed distance field）
  边缘附近：沿法线位移大 → 背景被压缩/拉伸 = 边缘透镜（Apple 的 lensing）
  中心区域：位移 = 0     → 内容正常透过（Apple：letting content shine through）
采样：WebGL fragment shader 一次 draw call（本机 Intel Arc/Mesa 已验证可用，xterm webgl addon 在跑）
     或 canvas2D + 预计算位移表（形状固定 ⇒ 位移场缓存一次）
```

- **形状固定 ⇒ 位移场可缓存**，稳态零成本；只有 resize/圆角变更时重算
- **局限要说清**：这样折射的只有**壁纸**，玻璃背后的终端内容不参与折射。但按 §1.3 的分层原则，
  导航层玻璃背后主要就是壁纸 ⇒ 观感上该有的玻璃感基本都在。
- ⚠ 这是新路线，**必须进阶段 0 实测（P6）**：WebGL 位移采样在 WebKitGTK 上的实际观感与帧成本，
  以及与 xterm 已有 WebGL 上下文共存的稳定性（`pane.ts:664-727` 那批 atlas 坑是已知前科）。

### 1.3 🔴 架构纠正：我上一版方案违背了 Apple 的分层原则

官方原文：

> Liquid Glass is best reserved for the **navigation layer**. **Avoid putting glass in the content
> layer** and **avoid putting within or on top of other glass elements** to maintain hierarchy.

> When placing elements on top of Liquid Glass, avoid applying the material to both layers.
> Instead, use **fills, transparency, and vibrancy** for the top elements.

我上一版写的「终端格子本身成为玻璃」「8→9 个玻璃作用面」**违背这两条**：终端是内容层，
且卡片浮层叠在玻璃终端上就是玻璃叠玻璃。**改为正确的三层映射**：

| 层 | 我们的对应物 | 材料 |
|---|---|---|
| **导航层** | 顶栏菜单、Dock 卡片浮层、右键菜单、设置弹窗、传输面板、toast | ✅ 真玻璃（含 lensing + 自适应） |
| **内容层** | 终端 pane、文件列表、待办正文、负载图表 | ❌ **不是玻璃** —— 薄填充 / 透明度 / vibrancy，让壁纸透出 |
| **玻璃之上** | 弹窗内按钮、卡片内标签、菜单项 hover | ❌ 不叠第二层玻璃，用 fill/transparency |

**这个纠正反而降低工作量与风险**：
- 终端不做 `backdrop-filter` ⇒ **P3（背后高速变化内容的帧成本）这个最大风险点直接消失**
- 只有导航层做玻璃，而导航层是**间歇出现**的（菜单/浮层打开时），不是常驻
- 内容层要的是「壁纸透出 + 文字可读」，用 alpha + dim 即可，比玻璃简单得多

⚠ 连带修正 §9 阶段 2 的范围：不再是「8→9 个玻璃作用面 + 终端半透明」，
而是「壁纸层 + 导航层玻璃重做（lensing）+ 内容层薄填充」。

### 1.4 高光重做的具体判据（替代「系数由实测反解」那套）

旧做法的问题不是数值不准，而是**模型错了**（描边模型 vs 曲面反射模型）。新判据：

| 维度 | 新规则 | 依据 |
|---|---|---|
| **静息态** | 边缘高光峰值 ≤ 底色 × 2.2（暗色底 19 ⇒ **峰值 ≤ 42**，而非现在的 173） | `the resting state stay visually quiet` |
| **几何响应** | 高光强度按 `SDF 法线 · 光源方向` 调制，**圆角处最强、直边中段最弱**；用 `conic-gradient` 或多段 inset 近似，不再四条边各一个常数 | `highlights that respond to geometry` |
| **瞬态** | 交互（hover/press/focus）时才「从内部发光」，起点在指针位置，向整块扩散并衰减；静息态不发光 | `illuminates from within... starting right under your fingertips` |
| **衰减形状** | 峰值到基线走**平滑曲线**（≥6px 过渡），禁止 1px 内掉 60% 以上 | 曲面反射不存在阶跃 |
| **阴影自适应** | 阴影 alpha 随背后内容明暗/纹理量变化：压着文字时加深、压着纯色亮底时减淡 | `increases the opacity of its shadow when it is over text... lowers... over a solid light background` |
| **尺寸自适应** | 大元素（菜单展开、侧栏）用**更厚**的材料：更深阴影 + 更强 lensing + 更柔散射 | `when glass flexes and morphs to larger sizes... simulate a thicker, more substantial material` |

> ⚠ 这些是**待实测的新判据**，不是已验证常量。旧的 0.26/0.34、1.90/1.00/0.70/0.46 那批系数
> 连同 `themes.ts:454-477` 的推导注释一起作废（它们反解的是错误模型）。**新数值必须重新用像素剖面定**，
> 且这次要测「圆角 vs 直边」的横向差异，而不只是纵向衰减。

另需补齐 Apple 的两个**变体**概念（我们现在没有）：
- **Regular**：自适应，任何尺寸/任何内容上都保证可读 ⇒ 对应我们的菜单、弹窗、顶栏
- **Clear**：永久更透明、**不自适应**，必须配 dimming 层；仅当①背后是媒体丰富内容②内容层不受 dim 影响
  ③其上的符号粗亮 —— 三条件同时满足才用 ⇒ 对应 Dock 浮层压在壁纸上的情形
- **两者绝不混用**（`They should never be mixed`）。我们的实现要把它做成显式的 `variant` 而非隐式效果。

### 1.5 程序生成壁纸（✅ 采纳用户方案，作为默认）

> 「若是用户不选择图片，初始或默认如何处理…采用分形算法、数学公式算法等各种方式生成经典图形」

**默认不内置任何图片**（省包体、无版权风险、随主题自动配色），改为**算法生成**。这是本分支
视觉的默认形态，用户选图只是可选覆盖。

#### 1.5.1 生成器清单（按「实现成本 / 观感收益 / 是否适合当玻璃背景」排序）

| # | 算法 | 数学核心 | 成本 | 适合度 |
|---|---|---|---|---|
| **G1** | **fBm / Perlin-Simplex 噪声**（分形布朗运动） | `Σ aᵏ·noise(2ᵏ·p)`，octaves 4~6，lacunarity 2，gain 0.5 | 低（纯标量循环） | ★★★★★ 低频柔和、无高频细节 ⇒ 玻璃背后最理想 |
| **G2** | **Domain warping**（域扭曲） | `f(p + f(p + f(p)))`，把 G1 的输出当输入坐标 | **中**（G1 复用 3 次；实测见 §1.6.2：1920 下 787ms、2560 下 1.4s） | ★★★★★ 有机流动感，最接近「液态」气质，**但必须放 Worker** |
| **G3** | **Superformula**（超公式，Gielis） | `r(θ)=[|cos(mθ/4)/a|ⁿ²+|sin(mθ/4)/b|ⁿ³]^(−1/n¹)` | 极低（极坐标采样） | ★★★★ 一个公式出无穷「经典图形」（星/花/晶体），适合做点缀层 |
| **G4** | **Lissajous / 谐波曲线** | `x=sin(at+δ), y=sin(bt)` | 极低 | ★★★ 线条感强，适合极简档 |
| **G5** | **Julia / Mandelbrot 集** | `z←z²+c` 迭代，逃逸时间着色 | 中（每像素 32~128 迭代） | ★★★ 观感强烈但**高频细节多**，需重度模糊才不抢文字 |
| **G6** | **Voronoi / Worley 噪声** | 到最近特征点距离 `F1/F2` | 中（网格加速后低） | ★★★★ 细胞/晶体感，F2−F1 出漂亮边界 |
| **G7** | **Reaction-Diffusion**（Gray-Scott） | `∂u=Dᵤ∇²u−uv²+F(1−u)` 迭代 | 高（需多帧收敛） | ★★ 生物纹理，但**要持续算**，违背「稳态零成本」 |
| **G8** | **Truchet / 递归分割**（Mondrian 式） | 随机四分数 + 弧线拼接 | 极低 | ★★★ 几何秩序感，适合「秩序」档 |

**推荐首发 4 个：G1 + G2 + G3 + G6**（低频柔和 + 有机流动 + 经典图形 + 晶体感），
G5/G7 后置（前者需重模糊、后者需持续计算，都与「玻璃背后要安静」冲突）。

⚠ **按 §1.6.2 实测修正实现方式**：G1/G3/G6 可同步生成（286~440ms），
**G2 必须放 Worker**（787ms @1920、1401ms @2560），首帧先出 `solid` 或 G1 再异步换图。
不要按「同步生成 + 超时降级」实现 —— 那是拿启动卡顿换实现简单。
`OffscreenCanvas` 与 `Worker` 已实测在 WebKitGTK 2.54.3 可用，该路线无阻碍。

#### 1.5.2 关键设计：生成的是「低频、可被玻璃安静压住」的图

Apple 的分层原则要求内容层不与导航层争夺注意力，反过来**壁纸也不能抢内容层的注意力**。
所以生成器必须满足三条硬约束（**不是审美偏好，是可读性判据**）：

1. **空间频率上限**：主要能量集中在 ≥80px 尺度（fBm 的最低 octave 波长 ≥ 窗口宽/8）。
   理由：高频壁纸会让终端文字背景逐字符跳变，`computeMcr`（`settings.ts`）的前景提亮无法补偿
   ——它假设背景是单一色值。这条是 G5/G7 被后置的原因。
2. **亮度动态范围收窄**：生成后做一次 `L → L' = mid + (L−mid)×k`（k≈0.35），
   把壁纸压进窄亮度带，再叠 `wallpaperDim`。这样终端文字对比度**逐像素方差可控**。
3. **主题派生配色**：从 `activeTheme().colors` 取 background/foreground/accent 三色，
   在 **OKLab** 空间插值（不用 sRGB —— sRGB 插值会出灰暗中点，这是已知的色彩学问题）。
   于是换主题壁纸自动跟着换，不需要用户重选。

#### 1.5.3 实现与性能

- **落点**：`src/wallpaper.ts`（新，纯前端，无后端命令）。生成到离屏 canvas → `toDataURL` 或直接当
  `CanvasImageSource` 交给 lensing shader。
- **只在三种时机重算**：首次启动 / 换主题 / 改壁纸设置。**窗口 resize 不重算**（生成一张
  大于窗口的图，用 `background-size: cover` 语义裁切）——这是「稳态零成本」的关键。
- **分辨率**：按 `min(devicePixelRatio, 1.5)` 生成，长边 ≤1920。1280×820@1.5 = 1920×1230 = **2.36M 像素**，
  G1 六 octave = 每像素 6 次 noise ⇒ **约 14M 次采样**。纯 JS 标量实现的量级估计在 100~400ms
  （**这是估算不是实测，P7 必须给真实毫秒数**）。
  超时则降到 4 octave + 长边 1280，或放 Worker（`OffscreenCanvas` 在 WebKitGTK 的可用性需验）。
- **种子**：`wallpaperSeed` 存 settings，保证「同一配置每次启动同一张图」——
  否则用户会以为壁纸在自己乱变。提供「换一张」按钮显式换种子。
- ⚠ **与 lensing 的耦合**：§1.2 的折射要按位移场重采样壁纸 ⇒ 壁纸必须是**可被 shader 采样的纹理**，
  不能只是 CSS `background-image`。所以 `wallpaper.ts` 要输出 canvas/纹理句柄，
  这决定了它不能简单实现成一个 `<div>` 的背景。

#### 1.5.4 设置面（替代上一版的 5 个字段）

```
wallpaperMode:  "generated" | "image" | "solid"   // 默认 generated
wallpaperAlgo:  "fbm" | "warp" | "superformula" | "voronoi"   // G1/G2/G3/G6
wallpaperSeed:  number                            // 同配置同图
wallpaperDim:   number  // 压暗 0~1，有下限（可读性）
wallpaperPath:  string | null                     // mode=image 时用，走 api.readFileBase64
wallpaperContrast: number // §1.5.2 的 k，默认 0.35，进阶项
```
`solid` 档 = 退回今天的行为（纯底色），给「不喜欢花哨」的用户，也是**性能兜底档**。

### 1.6 阶段 0 实测清单（✅ P6/P7 已完成，其余待测）

探针代码在 `canary/`（进仓库，可重跑）；`./canary/run.sh p6` / `p7` 一键复现。

**环境**：WebKitGTK **2.54.3**，MiniBrowser（目标引擎，非 chromium），`DISPLAY=:1`。

#### 1.6.1 ✅ P6 —— WebGL 位移场折射：**通过**

| 探测项 | 实测读数 | 判定 |
|---|---|---|
| WebGL 上下文 | **WebGL 2**，`renderer = Apple GPU` | ✅ 硬件加速可用 |
| `MAX_TEXTURE_SIZE` | **16384** | ✅ 2560×1600 壁纸无压力 |
| `OES_texture_float_linear` | `true` | ✅ 位移场可用浮点纹理 |
| FBO 渲染到纹理 | `fboOk: true` | ✅「壁纸自己算 → 当纹理采样」链路成立 |
| **位移场重采样** | `msLens = 1ms` / `msNoLens = 1ms` | ✅ 折射**无额外 CPU 开销** |
| `readPixels` 回读 | 2~3 ms，`readPixelsOk: true` | ✅ 判读可行 |
| **多 WebGL 上下文共存** | 额外 3 个全部成功 | ✅ 与 xterm WebGL 无冲突 |
| 上下文丢失 | `contextLost: false` | ✅ 稳定 |

**结论：§1.2 的真折射路线成立，不必退回「边缘光路」退路。** `lensing.ts` 可按原设计做。

> ⚠ **这个数据有一个必须记住的局限**：`gl.finish()` 在 WebKitGTK 上并未真正阻塞到
> GPU 完成（1ms 好得不合理），所以该读数只证明**没有 CPU 侧开销暴涨**，
> **不能**据此宣称「60fps 动画下依然 1ms」。真实帧成本要在连续动画中测
> （滑条拖动、壁纸漂移），属于 2b 阶段验收项，不要拿本表当免测依据。

#### 1.6.2 ✅ P7 —— 生成器耗时：**通过，但 G2 需 Worker**

三次重复取中位数，抖动 ±5%；着色与亮度压缩（§1.5.2 的 k=0.35）已计入。

| 算法 | 1920×1200@1 | 1920×1230@1.5 | 2560×1600 | 判定 |
|---|---|---|---|---|
| **G3 superformula** | **286 ms** | 320 ms | 525 ms | ✅ 同步生成 |
| **G1 fBm**（6 octave） | **329 ms** | 348 ms | 570 ms | ✅ 同步生成 |
| **G6 voronoi** | 440 ms | 476 ms | 810 ms | ✅ 可接受 |
| **G2 domain warp** | **787 ms** | 778 ms | **1401 ms** | ⚠ **必须放 Worker** |

能力探测：**`OffscreenCanvas` ✅ / `Worker` ✅ / `willReadFrequently` ✅**（三者均可用）。

**对 §1.5.1 推荐清单的修正**：文档原把 G2 列为 ★★★★★ 首发，但实测它是四者中最慢的
（1920 下 787ms，2560 下 1.4s）。**不能按「同步生成、超时再降级」实现** ——
那是拿启动卡顿换实现简单。正确做法：G2 走 Worker（`OffscreenCanvas` 可用，
可在 Worker 里直接生成 ImageBitmap），首帧先出 `solid` 或 G1，异步换图。

**对 §1.5.3 的量级校正**：文档估「100~400ms」，实测 G1/G3 落在该区间内（286/329ms），
G6 略超（440ms），G2 远超。故「纯 JS 标量实现」的悲观预估对 G1/G3 偏保守，
对 G2 偏乐观 —— 分算法看，不要一刀切。

#### 1.6.3 仍待测

| # | 待验命题 | 失败退路 |
|---|---|---|
| P1 | `backdrop-filter` 能否采样到 z 轴更低的壁纸层（`#app` 的 `isolation:isolate`+`overflow:hidden`+`border-radius` 三者都可能截断，`styles.css:68-84`） | 壁纸移出 `#app` 作兄弟节点 |
| P2 | 内容层薄填充下，xterm WebGL 渲染层能否保持背景透明（`pane.ts:241-261` 的 `theme.background="#00000000"`+`allowTransparency`） | Canvas 渲染器 / 独立半透明垫 |
| ~~P3~~ | ~~玻璃背后高速变化内容的帧成本~~ | **已消失**：§1.3 分层纠正后终端不做玻璃 |
| P4 | 壁纸是否需要固定层，避免终端重绘触发壁纸重新光栅化 | 静态 `<img>` + 外层 transform |
| P5 | 玻璃容器内 canvas 持续重绘（负载组件，§4.8.3）是否触发逐帧重采样 | 负载面板用内容层材料（本就该如此，§1.3） |
| P8 | **新高光判据的像素剖面**：横向（圆角 vs 直边）+ 纵向衰减，验证「峰值 ≤ 底色×2.2」是否真的既安静又看得见 | 与旧 0.26 档 A/B 对比，由用户拍板 |

**剩余顺序**：P1（壁纸能否被采样）→ P8（高光判据）→ P2/P4/P5。
P6 已过，原「P6 不过就退回边缘光路」这条分支不再需要准备。

---

## 2. ⚠ 最大技术风险：网格缩略图的可行性

用户要「网格方式展示每个终端的缩略图」。这**不是**截图问题，而是「N 个终端实时画面如何低成本地呈现」问题。

### 2.1 三条路，只有一条能走

| 路线 | 做法 | 判定 |
|---|---|---|
| **A. 缓冲区色热图** ✅ | 读 `term.buffer.active.getLine(i).getCell(x, cell)` 取 `getBgColor/getFgColor/getBgColorMode`，在离屏 canvas 上按「每格一像素」绘制，再缩放显示 | 公开 API（xterm 6.0.0 `typings/xterm.d.ts:1622,1690,1693,1677` 已核实存在）。成本 cols×rows，80×24=1920 格 @4fps ≈ 7.7k 次 getCell/秒，可接受。**不受 WebGL patch 与上下文丢失影响。** |
| B. WebGL readPixels | 从 `_charAtlas` / renderer 取真像素 | 依赖私有结构；`pane.ts:664-727` 已经在 patch 这个对象（`_updateModel`/`beginFrame`），再加读回会把已知的「atlas 碎片化乱码」「上下文丢失」两类坑放大成必现。且 GL 读回是同步阻塞管线。**否决。** |
| C. DOM 克隆 | clone `.xterm-rows` | xterm 6 默认走 WebGL/Canvas 渲染，DOM 里没有文本行。**否决。** |

### 2.2 必须对用户讲清的观感边界

路线 A 得到的是**「终端色块热图 + 粗略文本纹理」**，能辨认「这个终端在跑 vim / 那个在跑 top / 这个满屏红」（TUI 的色彩分布非常有辨识度），但**不是像素级镜像，文字不可读**。

可选增强（成本递增）：
- A1 纯底色热图（cols×rows 分辨率）
- A2 + 字符密度灰度调制（用 `getChars()` 是否为空格判密度）→ 能看出「哪里有文字块」，标题/框线可辨
- A3 + 叠加真实文本标签：把 `term.buffer` 前几行按等宽字体绘进缩略图 → 文字可读但成本高，且 CJK 宽度处理麻烦

建议默认 **A2**，提供「缩略图详细度」开关。这样即便将来 GPU 路径变了也不会返工。

### 2.3 缩略图的调度

- 只在浮层**打开时**渲染（关闭即停表），不要常驻
- 每个 pane 一个 `dirty` 位，输出回调里置位；渲染循环只重绘 dirty 的
- 打开瞬间先画一帧（不等定时器），之后按 4fps
- 现成的节流参照：`tabs.ts:120` 的 `scheduleRelabel`、`main.ts:1037` 的 60s 轮询

---

## 3. 布局模型：两棵树 —— 终端区原样保留，外面套一层网格

### 3.1 现状（核实过）

```
TabManager (tabs.ts:66)
 └─ Tab[]  每个 tab 持有一棵 Layout（layout.ts:14，二叉树，leaf = Pane）
    ├─ tab-bar 顶栏；单 tab 时 display:none（tabs.ts:329 / styles.css:304）
    ├─ 切 tab 用 visibility 而非 display:none —— 实测结论：非活动标签保持尺寸，
    │  切回不需从 0×0 重布局，消除「大字闪烁」（tabs.ts:319-322 原注释）
    └─ MAX_SPLIT_DEPTH = 5（tabs.ts:379）
```

改动波及面（`grep` 实数）：`main.ts` 有 **117 处 `tabs.`、53 处 `tab.layout`/`tabs.active`**；`layout.ts` 240 行里 `renderNode`/`attachDrag` 都写死 `node.pane`。

**这组数字正是「不要动 layout.ts」的理由**：改它要连带重写 53 处调用点的类型，
而收益只是省一个新文件。裁定两棵树后 `layout.ts` 零改动，代价见 §3.3。

### 3.2 ✅ 已裁定（2026-12-01）：tab 概念原样保留，只换呈现

> 「我不清楚你说的多个桌面是什么意思，我的想法在 tabs 这块其实本质没有变化，其实连配置都不必修改，
> 就是展示变了，比如就在顶部菜单有个网格类图图标点击即可出现可以选择的 tabs，快捷键也有」

采纳路线 **(iii) 的强化版**：**不引入工作区概念**，`TabManager`/`Tab` 数据结构与 session 格式全部不动，
只把「常驻 tab 栏」换成「顶栏图标 + 快捷键唤出的卡片网格浮层」。卡片 = 一个 tab。

这比我原先预设的 (i) 风险低一个量级，实测依据：

| 资产 | 结论 |
|---|---|
| `tabs.ts` 579 行 | `createTab`/`activate`/`reorderTab`/`closeTab`/`gcConnections`/`setBanner` **全部原样复用**，只删 `el`/`labelEl` 那套 tab 头 DOM 与拖拽换位（改到浮层里重做） |
| `main.ts` 117 处 `tabs.` 引用 | **几乎零改动** —— 它们调的是 `tabs.active` / `findPane` / `panesByConn` / `activePane`，与 tab 怎么显示无关 |
| `tabs.ts:319-322` 的 visibility 零重绘机制 | 完整继承（这是「切 tab 大字闪烁」的实测解，动不得） |
| `types.ts:104-117` `SessionTab` | 结构不变（§6 因此从「会话格式重做」降级为「leaf 加可选字段」） |
| `keybindings.ts` | `cycleTab`/`prevTab`/`nextTab` 三个动作已有键位，直接接到浮层；新增 `showDock` |

🔴 唯一待定的呈现细节：tab 栏整条消失后，「当前在哪个 tab」没有视觉提示。三个候选见 §10-新D。

**层级因此是清晰的两层**：
```
tab（= 卡片，浮层里选）          ← 原语义保留，只是不再常驻显示
 └─ 两棵树（§3.3）：primary cell 内是既有终端 Layout（零改动），外层新增 Grid（本次主战场）
```

### 3.2.1 卡片渲染的是「整棵分屏树」，不是单个 pane

一个 tab 内可能有多格。卡片按**两棵树的真实比例**拼合该 tab 的全部画面（§3.3）：
primary cell 里逐 pane 画热图并按终端分屏比例贴回，其他 cell 画组件标识块 —— 于是
tab 之间一眼可辨「左终端右文件」vs「四宫格」vs「单终端」：
- 一眼分辨「左右两栏 vs 四宫格 vs 单终端」，这是 tab 级信息而非 pane 级信息，比每格一张卡片更有辨识度
- 成本：cols×rows × 终端 pane 数。5 tab × 平均 2.4 pane ≈ 12 × 1920 ≈ 2.3 万次 `getCell`/帧 @4fps，仍远低于阈值；某 tab 超 8 个 pane 时只画前 8 个并打省略角标
- **非终端 cell 不画热图**（它们没有 buffer 可取），画组件图标 + `widget.title()`（§4.1 契约里 title() 就是为此存在的）
- 空格子画成明显的暗色空洞 + 中央小加号，让「哪里还没认领组件」在浮层里就能看见

### 3.3 新的数据模型

**✅ 关键简化（2026-12-02 裁定后）：不泛化 `layout.ts` 的 leaf —— 改成「两棵树」。**

> 「整体终端目前具备的能力不变，除了显示 tabs 的方式变了」
> 「终端功能收敛到主要区域…其他分割出来的选择区域则不能再去选择终端」

这两条合起来意味着：**终端那棵树可以原封不动复用**，新抽象只加在它外面。

```
Tab
 └─ Grid（新，外层网格树，cell = 可空容器，深度 0..3）
     ├─ primary cell ──→ Layout（现有 layout.ts 240 行，二叉 split，leaf = Pane）＝ 终端区
     └─ 其他 cell ─────→ Widget（files / todo / load / feed / image；**不可为 term**）
```

比上一版「leaf 从 Pane 泛化为 Slot」好在三处（都有实测依据）：

| 收益 | 依据 |
|---|---|
| `layout.ts` 240 行**一行不改**：`renderNode` / `attachDrag` / snap 对齐 / `depthOf` 全是成熟件，直接当终端区用 | `layout.ts:124 / 147 / 27` |
| `Pane`（1367 行）**连 `implements Widget` 都不用加**；`main.ts` 那 53 处 `tab.layout`、`tabs.ts:386 splitPane`、park/unpark、`panesByConn`、`snapLayout` 全部原地有效 | 「终端能力不变」正是靠这条兑现 |
| I2（primary ≥50%）从「在深层树里迭代收敛比例」降级为「外层浅树（≤3 层）的一次连乘检查」，几行判定即可 | §4.5.1 |

代价只有一个：`Grid` 需自带分割线拖拽。但那是 `layout.ts:147-239` 的同构复制 + 换宿主类型，
且外层最多 3 层 —— **不碰成熟件的风险远低于改造它**。

```ts
// src/grid.ts（新，~200 行）
export type GridNode =
  | { type: "cell"; id: string; role: "primary" | "slot"; widget: Widget | null }
  | { type: "split"; dir: SplitDir; ratio: number; a: GridNode; b: GridNode };

export interface Widget {   // 契约不变：只认宿主元素，不持 id（双宿主裁定见 §4.6.3）
  mountTo(host: HTMLElement): void;
  readonly element: HTMLElement;
  readonly kind: WidgetKind;
  title(): string; refit(): void; focus(): void; blur(): void;
  isBusy(): boolean; dispose(): void;
  serialize(): WMeta | null;
}
```

- `term` 的实现是个薄壳 **`TermRegion implements Widget`**：内部持一个现有 `Layout`，
  把 `panes()/split()/refit()` 转调出去，`isBusy()` 即 `hasBusyPane` 的逐 pane 判定。
- 空格子 = `cell.widget === null`，点击弹「+」菜单（§3.4）。
- `Grid` 暴露 `primary(): TermRegion | null`，供「新分屏继承 connId/cwd」等既有逻辑取源
  （`tabs.ts:390-392` 现在从被切分 pane 取，语义不变）。

### 3.4 两类分割：终端区 vs 网格区（✅ 2026-12-02 裁定）

「分屏」这个词在新模型里有**两个完全不同的动作**，必须分键位、分菜单、分文案，否则用户会以为功能被删了：

| | 在 **primary（终端区）**里 | 在 **其他 cell（网格区）**里 |
|---|---|---|
| 动作 | 现有分屏：`splitPane` 复用同 connId 开新 PTY channel（`tabs.ts:386`） | 网格再切分，产出一个**空 cell** |
| 能出终端吗 | ✅ 能，这是终端唯一能扩散的地方 | ❌ **不能**（I1） |
| 上限 | 沿用 `MAX_SPLIT_DEPTH=5`，1-based 语义不动 | `MAX_GRID_DEPTH=3`，**0 = 未分割** |
| 键位 | `splitRight` / `splitDown`（`keybindings.ts` 现成，`Ctrl+Alt+R/D`） | **新增** `gridSplitRight` / `gridSplitDown`（默认键位待定） |

关键一点：**焦点决定键位落到哪棵树**。焦点在终端里 → `Ctrl+Alt+R` 切终端；
焦点在组件里 → 同一个组合键应给**等价手感**而不是没反应。我倾向让 `splitRight/splitDown`
按焦点宿主分派（终端→Layout，组件→Grid），而不是新增两个动作 —— 少记一套键，
代价是设置界面里那两条的说明文字要改成「切分（终端/选区按焦点）」。

空格子（`cell.widget === null`）渲染为「液态玻璃 + 中央 + 号」，点击 → 弹「+」菜单
（复用 `ui.ts:94 showMenu`）；菜单项按 I1/I3 过滤：**非 primary cell 不列 term**、
已全局占用的组件显示「已在 Tab N ①」并可一键跳过去（§4.5.3）。

### 3.5 ✅ 已裁定（2026-12-02 修正）：网格切分产出空 cell，终端只在主区域内切

上一版我写的「分裂默认产出空格子、菜单首项就地开同连接终端」**作废** —— 那是在
「leaf 泛化」模型下的折中，两棵树模型下不需要折中：

- 终端区的分屏**行为完全不变**（能力不缩水，这正是你确认的那条）
- 网格区的切分**只产出空 cell**，永不产出终端（I1 的必然结果）
- `MAX_SPLIT_DEPTH = 5` 保持不动（🔴 是否收紧到 3 见 §10-T；叠出来的宽度问题见 §4.5.2b）

## 4. 组件注册表与 Dock 浮层

### 4.1 注册表

```ts
// src/widgets.ts（新）
export type WidgetKind = "term" | "files" | "image" | "todo" | "load" | "feed" /* 后续：agent, browser */;
export interface WidgetDef {
  kind: WidgetKind; label: string; icon: string;
  creatable: boolean;                 // 能否出现在「+」菜单里
  /** 内容指纹去重键；缺省 = kind 自身。作用域是**整个应用**（§4.5.3 裁定） */
  uniqueKey?: (cell: GridCell) => string | null;
  /** 是否吃掉 j/k/Space 等单键（§4.7.3），true 时不得冒泡到全局 onAppKey */
  ownsKeys?: boolean;
  /** 能否出现在非 primary cell 的「+」菜单里 —— term 在此为 false（I1） */
  primaryOnly?: boolean;
  create(cell: GridCell, arg?: unknown): Widget | Promise<Widget>;
}
export const registry = new Map<WidgetKind, WidgetDef>();
```
「后续会扩展很多组件」→ 这个注册表就是扩展点：新增组件只需 1 个 `WidgetDef` + 1 个实现文件，
不动布局/导航/会话任何一处。组件清单与逐个设计见 §4.6–§4.9。

### 4.2 现有组件的迁移成本（已核实，比想象低）

| 组件 | 现状 | 迁移 | 成本 |
|---|---|---|---|
| 本地/远程文件管理器 | `Explorer`（`explorer.ts:114`）已完全自包含：只依赖 `ExplorerBackend{list,home}` 接口（`explorer.ts:29-37`），`main.ts` 里现成有 `localBackend()` / `remoteBackend(connId)`（`main.ts:1691`） | 进格子只需包适配器；**但「升级」要补 6 类写操作**（§4.6） | 适配器低 / 升级中~高 |
| liofile 浮动层 | `main.ts:432-486`：手工建 `.liofile-overlay` div，按 `pane.element.getBoundingClientRect()` 定 size，挂 body，capture 阶段拦 ESC | 变成「挂进 slot」，**删掉整段 fixed 定位与 ESC 拦截代码**（这是本次改造里少见的「直接删代码」的收益） | **低（净简化）** |
| lioimage 查看器 | `handleHimage`（`main.ts:311-325`）已经支持 `mount` 到 `tab.layout.container` | 同上，mount 目标换成 slot | 低 |
| 左右侧边栏面板 | `#remote-panel` / `#explorer-panel`（`index.html:61-63`）+ `panelResize.ts`（比例存 localStorage） | 删除；浮动能力改由统一宿主协议承担（§4.6.3） | 低（净删 ~256 行） |
| 传输面板 | `transfers.ts` 状态机（begin/update/complete/fail + armRetry） | 保留为全局浮层（不属于任何格子，跨 tab） | 低 |

### 4.3 ✅ 已裁定（2026-12-02）：采纳方案 C —— 网格为主 + 保留浮动弹出（对比依据保留）

**先纠正一个容易误解的地方：它们不是「占位的侧栏」，而是浮在终端上的抽屉。**
`styles.css:742-788`：`position:absolute; z-index:60`，靠 `transform:translateX(±100%)` + `opacity` 做进出动画，
`.open` 才可见；默认 `width:45%`，可被 `panelResize.ts` 拖到 80%~100% × 45%。
**打开时是直接盖住终端的，不是把终端挤窄**。左右对向摆放是为了「互相拖拽」（`styles.css:766` 原注释）。

| 维度 | 现状：浮动侧栏 | 收进网格（成为格子） |
|---|---|---|
| **与终端的空间关系** | **遮挡**：打开即盖住 45% 宽的终端 | **共存**：终端与文件树各占一格，互不遮蔽 |
| 终端画面是否被吃 | 是（临时的，再点图标即滑走） | 否，格子边界固定 |
| 尺寸调节 | `panelResize.ts`（96 行）：顶边调高、内侧边调宽，比例存 localStorage | 复用 `layout.ts:147` 分割线拖拽（已有 snap 对齐），**零新代码** |
| 每 tab 独立实例 | 是（`tab.explorer` 挂在 Tab 上，`main.ts:1647`） | 是（格子本就在某棵布局树里） |
| 每连接独立实例（远程） | 是（`remoteExplorers: Map<connId, Explorer>`，`main.ts:1690`） | 是，同一个 Map 可继续用 |
| 两个文件树并排 | 勉强（左 45% + 右 45%，中间只剩 10% 终端，基本没法用） | ✅ 天然支持，还能加第三个 |
| 跟随终端 cwd 自动定位 | 有（`pane.isLocal` → `resolveLocalCwd()` → `init/reveal`） | 逻辑照搬即可；但格子常驻，**「谁驱动它跳目录」要重新定义**（见下） |
| 关闭后状态保留 | 面板常驻 DOM，Explorer 实例不销毁，滚动/选中保留 | 格子被关才销毁 —— 等价，需分清「关格子」vs「隐藏格子」 |

**唯一真正的语义损失**：现状能「全屏终端 + 临时掀开文件树看一眼 + 立刻滑走」，这个动作不需要重排布局、
不打断当前视线焦点。收进网格后，「临时看一眼」变成一次结构性操作（切格子 / 开新格）。
`liofile`（无 `-w`）那个「等同再点一次图标」的开关手感会退化。

**推荐：方案 C —— 网格为主，保留「临时预览浮层」这一能力（但不保留侧栏实现）。**
1. 主路径：文件管理器作为 `liofile` 组件进网格；两个固定 `aside` 与 `panelResize.ts` 下线
   （净减 96 行 + `main.ts:1639-1799` 约 160 行面板同步逻辑）。
2. 「临时掀开」的手感交给**已有的** `liofile -w` 浮动层（`main.ts:432-486`）承担 —— 它本来就是为
   「不重排布局地看一眼」设计的。于是该能力从「侧栏专属」变成「任意组件通用」，覆盖面反而更大。
3. 即：**侧栏只是 `-w` 浮动层的一个退化特例**。删掉它不丢能力，只丢一个键位；
   把 `liofile`（无参）从「开关侧栏」改映射为「在当前格旁切出一个 liofile 子格」。

三个诉求同时满足：网格是唯一组织范式、`panelResize` 这类补丁代码消失、「临时看一眼」手感更强。

### 4.4 两个浮层要分清：Tab 选择器 vs 格子导航

裁定 §3.2 后，「网格浮层」其实承担两件事，**建议实现为一个浮层的两种状态**（避免两套 DOM 与两套键盘导航）：

| | **L1：Tab 选择器**（替代常驻 tab 栏） | **L2：格子导航**（tab 内部） |
|---|---|---|
| 卡片单位 | 一个 tab（拼合整棵分屏树的热图，§3.2.1） | tab 内一个 slot |
| 触发 | 顶栏网格图标、`showDock` 快捷键、`cycleTab`/`prevTab`/`nextTab`（`keybindings.ts` 已有键位） | 进入某 tab 后按方向键 / 再按一次同一键进下一层（待定） |
| 选择 | Enter/单击 = 切到该 tab | Enter/单击 = 聚焦该格子 |
| 关闭当前项 | Ctrl+W / Delete → `requestCloseTab`（`main.ts:556`，含 busy 确认） | 同 → `requestClosePane`（`main.ts:826`） |
| 拖拽换位 | 保留 `reorderTab`（`tabs.ts:350`，逻辑现成，只是宿主 DOM 从 tab 头换成卡片） | 格子换位本次**不做**（二叉树上交换 leaf 语义模糊） |
| 呈现 | 全屏覆盖，壁纸上叠 3~4 列卡片 + 当前 tab 高亮描边 | 同一浮层「下钻」：当前 tab 卡片放大、其余淡出，露出内部分格 |

- 卡片必须含**原 tab 标题**（用户明确要求「原来的终端 tabs 标题功能得有，这个是标记」）——
  标题源就是 `tabs.ts:109 setLabel` / `:99 applyLabel` / `:138 dirLabel`，含 `目录:进程`、连接名、`[AI]` 类标记等既有语义，**整段复用，不要另造一套命名**。
- 无障碍：焦点环 ≥2px，壁纸上描边 + 阴影双重指示（壁纸明暗不可控，只靠描边会看不见）。
- 🔴 待定（见 §10-新D）：tab 栏消失后，「当前在哪个 tab」缺少常驻视觉提示。

---

### 4.5 ✅ 布局硬约束与唯一性（2026-12-02 裁定，本节是设计而非待决）

#### 4.5.1 三条不变量（在 `Grid` 层强制，不靠 UI 约定）

| # | 不变量 | 实现要点 |
|---|---|---|
| **I1** | 终端只存在于 **primary cell**；其他 cell 一律开不出终端 | 「+」菜单在非 primary cell 里**不列出 term 项**（不是点击报错）；`Grid.add` 断言兜底 |
| **I1b** | primary 恒为**沿 root 一路取 `a`、落到第一个 cell** | `layout.ts:124` 的 `renderNode` 里 a 恒在左/上 ⇒「左上角」零几何计算即成立，且不随嵌套错位 |
| **I2** | primary 实测宽 ≥50% **且** 高 ≥50% | 见下方连乘式；拖破即吸附回 50% |
| **I3** | 同一 `uniqueKey` 在**整个应用内**最多一个实例 | 全局索引 `WidgetIndex`，见 §4.5.3 |

**I2 的实现（比上一版简单一个量级）**：primary 恒走 a 路径，所以

```ts
// 沿 root → primary 收集祖先 split：row 影响宽度、col 影响高度
widthFrac  = ∏ (a.dir === "row" ? a.ratio : 1)
heightFrac = ∏ (a.dir === "col" ? a.ratio : 1)
// 任一 < 0.5 ⇒ 从最外层起把该层 ratio 抬到刚好满足，clamp 进 [0.1, 0.9]
```
外层最多 3 层 ⇒ 最多 3 次乘法，无需迭代收敛。吸附反馈复用 `layout.ts:154` 的 `snap-guide` 视觉语言。

**已验证：`MAX_GRID_DEPTH=3` 与 I2 不冲突。** 4 个 cell 且 primary 保持 ≥50%×50% 的一种摆法：

```
row 0.5 ─ a = primary（50% 宽 × 100% 高）✓
        └ b = col 0.5 ─ a = cell2（25% 宽 × 50% 高）
                     └ b = row 0.5 ─ a = cell3（12.5% 宽 × 50% 高）
                                  └ b = cell4（12.5% 宽 × 50% 高）
```

1280×820 下最小的 cell3/cell4 ≈ **160×410 px** —— 放文件树、放单列负载够用，放待办的
「列表 + 详情」双栏明显不够（→ §4.7.3 那句「宽度不足时降级为抽屉」从假设变成**必现路径**，
待办组件必须实现窄模式）。这也说明外层 3 层不是拍脑袋，而是几何上刚好用尽。

**I1 的弹性**：primary 是「角色」而不是「类型」—— 现在恒为 `term`，将来「主区域也能选别的组件」
时只需允许 `primary.cell.role` 换 widget，**I1 仍成立**（终端不扩散到其他 cell）。
primary 被关掉时按 `prune` 上提兄弟，并让**左上第一个 cell 接任 primary 角色**；若该 tab 一个 cell 都不剩，
Grid 退化为单个 primary cell 并重建终端区（对齐现状「最后一个 pane 关闭即关 tab」的语义，`layout.ts:71-83`）。

#### 4.5.2 深度基准：外层 3（0-based）／内层不动

| 树 | 上限 | 计数基准 |
|---|---|---|
| **Grid（外层，选组件那一层）** | `MAX_GRID_DEPTH = 3` | **0 = 整块未分割；每做一次分割/选择 +1**（用户明确：「最开始是 0，从有选择开始算」）⇒ 最多 4 个 cell |
| **Layout（终端区内部，多终端分屏）** | 沿用 `MAX_SPLIT_DEPTH = 5` | 不动，见下方 🔴 |

⚠ **一个会静默少一层的坑**：既有 `depthOf` 是 **1-based**
（`layout.ts:27-33` 的 `walk(this.root, 1)`，根 pane 返回 1），而 `tabs.ts:387` 的判定写作
`if (tab.layout.depthOf(target) > MAX_SPLIT_DEPTH) return null`。新 `Grid.depthOf` 要**自己写 0-based 版本、
判定写作 `>= MAX_GRID_DEPTH`**，绝不照抄那两行 —— 照抄的结果是用户得到 2 层而不是 3 层，且没有任何报错。
文案也要跟着改：`tabs.ts:422` 现为「已达到最大切分层级（5 级）」，Grid 侧应是「最多再分 N 格」这种剩余量表述。

> 🔴 唯一待确认（§10-Q）：外层限到 3 后，**终端区内部的分屏是否也收紧到 3**？
> 我按「不动、保持 5」实现，因为你刚确认过「终端目前具备的能力不变」。
> 若你其实想统一收成 3，改动只是 `tabs.ts:379` 那个常量 + 一句文案，随时可切。

#### 4.5.2b 🔴 两棵树叠起来的真实后果：终端会比现在挤一半

把 I2（primary ≤50%×50%）与内层 `MAX_SPLIT_DEPTH=5` 相乘，在 1280×820 下：

| | 改造前基线（现状） | liquidio（本方案） |
|---|---|---|
| 终端可占空间 | 整窗 1280×820 | primary = **640×410**（I2 的上界即此） |
| 叠满 4 次 0.5 切分后最窄 | 1280×0.5⁴ = **80px ≈ 10 列** | 640×0.5⁴ = **40px ≈ 5 列** |

⚠ 且**不会报错、不会自动收敛**：`pane.ts:1071` 的 `refit()` 里没有最小 cols/rows 保护
（全文件只有 `minimumContrastRatio`，`:262`），`fit.fit()` 会诚实算出 5 列并把 SIGWINCH 发给远端。
结果是一条不可用的窄终端，用户只能靠拖分割线自救。

**两个应对（都做，不互斥）**：
1. **`MIN_COLS/MIN_ROWS` 地板**（新增，~10 行）：`refit()` 里若 `term.cols < 20 || term.rows < 5`
   则跳过本次 resize（**不发 SIGWINCH**，避免把正在跑的 TUI 搅坏），等尺寸恢复再试。
   这是加固、不改既有正常路径行为，与「终端能力不变」不冲突。
2. §10-T 的取舍由此有了具体数字：**外层 3 + 内层 5 ⇒ 单终端最窄可到 5 列**。
   我仍按「内层不动」实现（遵你的确认），但把它做成可一键切的常量，并在阶段 3 验收时
   实测「primary 拖到最小 + 内层叠满」的观感，再由你定收到 3 还是保留 5。

#### 4.5.3 组件唯一性 = 全局（2026-12-02 裁定：「不重复是整个应用」）

```ts
// widgets.ts：跨 tab 的唯一实例索引
export class WidgetIndex {
  private at = new Map<string, { tabId: string; cellId: string }>();
  /** 已占用则返回旧位置（不抛错，交由调用方决定「跳过去」还是「拒绝」） */
  claim(kind: WidgetKind, key: string, at: Loc): Loc | null;
  release(key: string): void;
}
// key = def.uniqueKey(cell) ?? def.kind —— 无 uniqueKey 的组件即 kind 自身唯一
```

| kind | key | 全局语义 |
|---|---|---|
| `term` | 不参与去重 | 每个 tab 的 primary 各有一套终端，跨 tab 天然多开 |
| `files` | `files:${backend.kind}:${connId ?? "local"}` | 全局一个本地面板 + **每条连接一个**远程面板（不同连接可并存） |
| `image` | `image:${paths.sort().join("|")}` | 同批路径重复打开 → 复用实例 |
| `todo` / `load` / `feed` | = kind | 全局仅一个 |

**全局唯一换来一个更好的交互**：判重不再是「置灰 + 解释为什么不能开」，而是
「**跳过去**」——「+」菜单里显示 `待办 · 已在 Tab 3 ②`，点击即 `activate(tab) + focus(cell)`。
这顺手让 Dock 浮层多出一个「组件索引」能力（跨 tab 直达某个组件），比 per-tab 版有用得多。

**必须一起改掉的两处既有代码**（它们与 I3 直接冲突）：
1. `tab.explorer: Explorer | null`（`tabs.ts:55`）与 `main.ts:1647` 的 `tab.explorer = new Explorer(localBackend())` ——
   这是「每个 tab 一个本地文件面板」，**删掉**，改由 `WidgetIndex` 供实例。
2. `remoteExplorers: Map<string, Explorer>`（`main.ts:1690`）—— 它**已经是**「按 backend 身份全局复用实例」的雏形，
   与 I3 同构，正好一般化成 `WidgetIndex`，不是重写而是收编。

> ⚠ 副作用要说在前面：外层最多 4 个 cell + 全局唯一，意味着「这个 tab 只能放 4 种不同组件」，
> 而且想开第二个 todo 一定落在别处。UI 上**必须显式告知位置**（`已在 Tab 3 ②`），
> 否则用户会以为按钮坏了 —— 这是全局唯一这个决定唯一的体验代价。

### 4.6 组件：文件面板升级（`files`）

现状 `Explorer`（505 行）只是「只读列表 + 上传/下载入口」——右键菜单里**唯一的写操作是上传**
（`explorer.ts:450-489`：预览/上传/进入目录/刷新，**没有新建、重命名、删除、chmod**）。
升级方向按"补齐文件管理器本应具备的能力"来定，而不是加花样。

#### 4.6.1 后端缺口（这是主要工作量）

`ipc.ts` 现在只有 48 条命令（`lib.rs` generate_handler 已核对），**无任何文件系统写操作**。
需要新增（远程侧 `sftp.rs` 其实已有底层原语，只是没暴露为命令）：

| 新命令 | 远程实现 | 本地实现 | 备注 |
|---|---|---|---|
| `fs_mkdir(dir)` | `sftp.create_dir`（`sftp.rs:909` 已在用） | `std::fs::create_dir` | 已存在则报错，不静默 |
| `fs_rename(from,to)` | `sftp.rename`（`sftp.rs:1309` 已在用） | `std::fs::rename` | ⚠ 覆盖语义要显式：走「临时名 + rename」那套既有纪律（`xfer.rs:1240` 注释） |
| `fs_remove(path, recursive)` | `remove_file`/`remove_dir`（`sftp.rs:926-931`） | `remove_file`/`remove_dir_all` | 目录递归**必须二次确认**；远端递归删除要带深度与条目上限护栏 |
| `fs_chmod(path, mode)` | `setstat`（`sftp.rs:467` 已有权限序列化 + 单测） | `std::fs::set_permissions` | 权限编辑器 UI 复用 `perms_string`（`sftp.rs:209`）的逆运算 |
| `fs_mkdir_p` | 已有 `exec_capture("mkdir -p")`（`sftp.rs:969`） | 同上 | 抽出来复用，别新写 |
| `fs_link(target, linkPath, soft)` | `sftp.symlink` / `hard_link` | `std::os::unix::fs::{symlink,hard_link}` | Windows 分支直接返回"不支持" |

设计原则：**统一成一个 `FsBackend` trait 而不是 6 个独立命令**，让 `explorer.ts` 的 `ExplorerBackend`
接口（`explorer.ts:29`）从 `{list, home}` 扩展为 `{list, home, mkdir, rename, remove, chmod, link}`，
本地/远程各一个实现 —— 这样 `Explorer` 组件仍然不知道自己在操作哪一侧，与现有解耦方式一致。

⚠ 失败路径要有回滚纪律。`sftp.rs` 里上传失败会 `remove_file` 清理残留（`sftp.rs:650/666`），
新写操作必须同构：远端 rename 前若目标已存在，按 `confirmOverwrite` 设置（`types.ts:69`）决定是否询问。

#### 4.6.2 前端能力

| 能力 | 做法 | 复用什么 |
|---|---|---|
| 目录树侧栏 | 懒加载子层，只展开当前路径链 | `ExplorerBackend.list` 现成 |
| 拖拽移动（非复制） | 扩展现有 `DND_MIME`（`explorer.ts:13`）加 `mode:"move"` 字段 | `installDrop`（`explorer.ts:243`） |
| **同屏双面板互拖**（本地↔远程） | 网格里放两格即可，`uniqueKey` 允许不同 backend 并存 | 现侧栏左右对放的原意（`styles.css:766`），比浮层更好用 |
| 面包屑 + 路径编辑 | 保留 `ex-path` 输入框，加层级跳段 | `explorer.ts:157` 的 innerHTML 骨架小改 |
| 排序 / 筛选 | 名称/大小/时间，隐含「只显示可传输类型」 | `entries` 数组（`explorer.ts:143`）本地排 |
| 多选批量操作 | 已有 `selection: Set<number>`（`explorer.ts:146`） | 直接接上右键菜单 |
| 权限编辑器 | 三列 checkbox + 八进制输入 | `showFileTooltip` 已在显示 perms（`ui.ts:244`） |
| 大目录性能 | `list` 返回超 N 条时虚拟滚动 | ⚠ 现状是全量建 DOM 行（`renderRow` 逐条 append），5 万条会卡死 |

#### 4.6.3 仍保留"弹出浮动"

> 「文件面板等仍然有弹出浮动的功能」

即浮动层与格子**两种宿主共存**，`liofile -w` 的既有语义不变（不重排布局地看一眼）。做法是**统一宿主协议**：

```ts
// widgets.ts
export interface Widget { /* ... */ }
/** 浮层宿主：比 Widget 少 slot 语义，多定位与生命周期 */
interface FloatingHost { element: HTMLElement; bounds: DOMRect; close(): void; }
```
`Explorer` 等组件**只认 `mount: HTMLElement`**，不关心它是 slot 还是浮层容器。于是：
- 进格子 → mount 到 `slot.el`
- 浮层 → mount 到 `.liofile-overlay`（现有 DOM 结构不动）
- **同一实例不能同时两处**：`widget.host` 单一所有权，打开浮层时若该组件已在格子里 → 浮层不新建实例，
  而是把格子实例"摘出-挂到浮层"，关闭时挂回原 slot。避免两个 Explorer 实例对同一目录并发刷新的竞态。
- 浮层要**跟随格子尺寸**：现状 `liofile -w` 是一次性取 `getBoundingClientRect()`（`main.ts:435-441`），
  格子 resize 后浮层就错位了。改成挂 ResizeObserver（`pane.ts` 已有同款用法可循）。
- ESC 关闭的 capture 拦截（`main.ts:476`）保留，但要**只在浮层有焦点时拦**，否则会吞掉格子里终端的 ESC。

---

### 4.7 组件：待办事项（`todo`）

> 「支持标题、分类、可编辑内容要比较丰富，支持图片」

#### 4.7.1 数据模型

```ts
// src-tauri/src/todo.rs（新）→ ~/.config/liquidio/todos.json
interface TodoItem {
  id: string;                 // uuid（依赖现成，uuid crate 已在用）
  title: string;              // 标题（必填，列表主行）
  category: string;           // 分类（可空 → "未分类"；分类是扁平标签，非树）
  done: boolean;
  body: string;               // 富文本正文（Markdown 源文，见 4.7.2）
  images: TodoImage[];        // 附件图片（磁盘存储，不进 JSON）
  pinned: boolean;
  due: number | null;         // 时间戳
  priority: 0 | 1 | 2;        // 低/中/高
  createdAt: number; updatedAt: number;
  order: number;              // 分类内手工排序
}
interface TodoImage {
  id: string; mime: string; bytes: number;
  path: string;               // 相对 liquidio/todo-img/ 的文件名
  w: number; h: number;       // 存下来 → 渲染时占位防抖动
}
```

**图片为什么不内联 base64**：`todos.json` 若内嵌图片，一次编辑就重写整个 JSON 并触发
`update_locked` 的全量 flock（`settings.rs:388`）——几张图就是几 MB，编辑一次卡一次。
改为独立文件 + JSON 只存引用。落点 `~/.config/liquidio/todo-img/<id>.<ext>`，
写入走既有 `set_owner_only`（`settings.rs:367`）与「临时名 + rename」原子写纪律。

#### 4.7.2 富文本：不要引入编辑器框架，走 Markdown 双栏

`package.json` 里 **`marked@18` 与 `highlight.js@11` 已是 dependencies**，但当前**无人 import**
（只有 `src/ai/renderer.ts` 读 `window.__marked_parse`，而 ai/ 目录已随 agent 下线不参与编译 —— 记忆已确认）。
本次正好把它们**重新接上，改为正规 ESM import**，零新增依赖：

- 编辑区：`<textarea>` 写 Markdown + 工具条（粗体/列表/代码/插入图片）
- 渲染区：`marked.parse()` → **必须过 sanitizer**，见 §4.7.4
- 代码高亮：`hljs.highlightElement`（`ai/renderer.ts:96-98` 的写法可参考其块级分割思路）
- 所见即所得（WYSIWYG）？**本次不做**。理由：contenteditable 在 WebKitGTK 上有 CJK 输入法的老问题——
  项目专门为它写了 `imeGuard.ts`（122 行）来治「重复上屏/带出历史」，那是终端的隐藏 textarea；
  换成真 contenteditable 等于把同一类坑再引一遍且更难治。**先双栏，验证需求后再考虑**。
- 图片插入路径：① 从文件面板**拖图进来**（复用 `DND_MIME`，几乎零成本，且两个组件天然打通）
  ② 粘贴板截图（`navigator.clipboard.read()` + 已装的 `clipboard-manager`）③ 选文件（`plugin-dialog` 已在用）

#### 4.7.3 交互

- 列表：按 category 分组，组内 pinned → due → order；单击行选中，双击进编辑
- 右侧详情面板：编辑标题/正文/分类/优先级/截止（**格子宽度不足时降级为抽屉**，
  小格子里放双栏富文本没意义 —— 这也正好验证 §4.5 的 primary≥50% 规则的价值）
- 快捷录入（Quick Add）：一个输入框，支持 `买牛奶 #家庭 !高 @明天` 解析出 title/category/priority/due。
  待办组件最大的流失原因是录入太慢，这一条优先级高于所有视觉细节。
- 分类管理：不建独立"分类实体"，分类 = 项目上出现的字符串集合（`Set` 派生）。少一层 CRUD，
  且不会出现删了分类留下孤儿项。
- 键盘：`j/k` 移动、`Space` 勾选、`Enter` 编辑、`Esc` 收起 —— 与终端共存时**必须让组件自己吃掉这些键**，
  不能冒泡到全局 `onAppKey`（`pane.ts:194`）。这条要在 Widget 契约里定死（`ownsKeys(): boolean`）。

#### 4.7.4 ⚠ 安全：这是本分支第一个会渲染"任意文本"的组件

`marked` 输出直接进 `innerHTML` = 存储型 XSS。现状全仓 27 处 `innerHTML`（`ui.ts`/`dialogs.ts`/`explorer.ts`）
**输入都是应用自己生成的字符串**，唯一例外是 `showFileTooltip` 把文件名塞进 DOM —— 而项目对不可信输入的
既有态度非常明确（`local.rs:296`：liossh 脚本的存在就是为防「恶意文件名伪造 OSC」）。所以：

1. **CSP 现在是 `null`**（`tauri.conf.json:27`）—— 无脚本限制。`markdown` 组件一上就必须补 CSP，
   至少 `script-src 'self'`。这是**新引入的攻击面**，不能省。
2. marked 配 `{ breaks: true, gfm: true }`，并**禁用原始 HTML 直通**（marked 默认允许 `<img onerror>`）。
   要么加白名单 sanitizer（手写一个 ~60 行的属性过滤即可，不必引 DOMPurify），
   要么 `marked` 的 `sanitize` 替代方案：解析后遍历 DOM 删非白名单标签/属性。
3. 图片 `src` 只允许应用自己生成的 `blob:`/data URL 与本地路径 —— 正文里写的 `http(s)://` 外链图
   一律不自动加载（避免被追踪 / 加载远端内容）。
4. **待办数据永不进会话快照**：它是用户数据，不是窗口状态。会话只记「哪个格子挂着 todo」。

---

### 4.8 组件：系统负载（`load`）

> 「默认就是自动模式：可以根据终端的区域是否为远程连接而显示远程还是本地负载」

#### 4.8.1 "自动模式"的判定源

关键问题：**"终端的区域"指焦点格，还是 primary 格？** 我选 **primary**（理由：负载是"我这台机器现在怎么样"，
焦点在文件面板里跳来跳去时负载图不该跟着变；primary 是那个稳的锚）。

```ts
// auto 模式的判定，纯函数
function resolveLoadTarget(primarySlot: Slot | null, tab: Tab): LoadTarget {
  const pane = primarySlot?.widget;
  if (pane instanceof Pane && !pane.isLocal) return { kind: "remote", connId: pane.connId };
  return { kind: "local" };
}
```
- `Pane.isLocal` 现成（`pane.ts:771`），`pane.connId` 现成，`connMeta` 表在 `main.ts:70`
- 提供手动覆盖：下拉选「本机 / 某连接」，覆盖后不再跟随 primary（并记住选择到 `wmeta`）
- ⚠ **primary 换连接时负载必须立刻重采样**；primary 被关掉（`prune` 上提）时随之切换 —— 这三个事件
  两棵树都要能通知到组件。**`Grid` 需要一个 `onPrimaryChange` 广播**（primary cell 的 widget 换了、
或 primary 角色上提给别的 cell 时发出），这是新机制，别漏 —— 没有它，负载面板会在连接切换后
继续显示上一台机器的数据（静默错误，比崩溃更糟）。

#### 4.8.2 采集实现（零新增重型依赖）

| 指标 | 本机 | 远程 | 依据 |
|---|---|---|---|
| CPU | 读 `/proc/stat` 两次求差 | 同左，经 exec | 无依赖，纯文件读 |
| 内存 | `/proc/meminfo` | 同左 | 同上 |
| 磁盘 | `/proc/mounts` + `statvfs`（`libc` 已在 Cargo.toml:31） | `df -P` 解析 | 同上 |
| 网络 | `/proc/net/dev` 求差 | 同左 | 同上 |
| 负载/进程 | `/proc/loadavg`、`ps` | 同左 | 同上 |
| 温度（可选） | `/sys/class/thermal` | — | 有就读，没有就隐藏该行 |

**远程用一条聚合脚本，不用 5 次 exec**：
`sftp.rs:1180` 的 `exec_capture` 每次调用都要 `channel_open_session` + 等 channel 关闭，**10s 超时**
（注释明确「必须限时」，因为它在关键路径上）。5 次 = 5 次握手，且任一半开连接能把面板拖住 10 秒。
→ 设计成**一次 exec 跑一段 POSIX sh 打印统一分隔符的指标**，前端按分隔符切。
⚠ `exec_capture` 是 `sftp.rs` 的私有 `async fn`，要提到 `pub(crate)` 复用，别复制一份（`xfer.rs:349` 已经
有一份同名私有实现 = 项目里已有二份，这是既有的重复，新代码不该加第三份）。

**必须走 `spawn_blocking` + 缓存 + 节流**：
- exec 是网络操作，放 tokio worker 上有假死前科（`conn.rs:353-357` 注释详述了同类问题如何导致
  「应用假死、只能重启」）→ 照该文件的既有做法挪到 blocking 池
- 采样周期 **≥3s**，面板不可见时（浮层收起/格子隐藏）**完全停表**
- 失败一次即进入 60s 冷却并显示"上次成功 N 秒前"，**绝不自动重试风暴**

#### 4.8.3 渲染

- 折线图用**自绘 canvas**（2D，几十行），不引 ECharts：本项目零 UI 框架、前端 11.9k 行，
  为 4 条曲线加一个 300KB 依赖不合比例
- ⚠ **玻璃 + canvas 是本分支未验证的组合**（§1.3 P2 同类风险）：`backdrop-filter` 元素内的 canvas
  每帧重绘会触发玻璃重采样。负载面板恰是"每 3 秒重画一次"的持续动画 ——
  **必须进阶段 0 的实测清单��P5）**。⚠ 但按 §1.3 的分层纠正，负载面板属**内容层**、本就不该做玻璃，
  所以这条风险大概率自动消解；P5 仍要测，用于确认「内容层薄填充 + canvas」没有别的合成开销。
- 历史环形缓冲：本机/远程各存 120 点（10 分钟 @5s），内存可忽略；切连接即清空（不拼接不同机器的数据）

---

### 4.9 组件：资讯订阅（`feed`）—— 待讨论，仅列开放问题

> 「频道、订阅源设置，现在的订阅可能不同了，最多是搜索抓取等，这个得稍后详细讨论」

我理解你说的是：传统 RSS 阅读器那套（预置源、目录站、分享订阅）已经失效大半，
真正需要的是"**我关心某个主题 → 它去搜 → 抓正文 → 给摘要**"。这条路线我认可，
但它比前三个组件重一个量级，所以这次只把**边界与坑**定下来，详细设计另开一轮。

#### 4.9.1 现状能力核对（决定可行性）

| 需要 | 现状 | 结论 |
|---|---|---|
| HTTP 客户端 | `Cargo.lock` 里 **`reqwest@0.13.5` 已在**（作为 tauri 的传递依赖，见 lock:4606） | ⚠ **但它没启用任何 TLS 后端**：全 lock 里 `rustls/native-tls/openssl` 命中数为 **0**。russh 走的是 `aws-lc-rs`（lock:3694） |
| HTTPS 抓取 | 需要显式启用 TLS feature | **要新增依赖决策**：`reqwest` 提为直接依赖 + `rustls-tls`（会引入 rustls 全家），或复用 `aws-lc-rs`（russh 已经付了这个成本，`aws-lc-sys@0.47` 已在编译）→ **我倾向后者**，不新增独立 crypto 栈 |
| RSS/Atom 解析 | **`quick-xml` 已在 lock 里**（3468/3477 两个版本，传递依赖） | 提为直接依赖即可；但"搜索抓取"的主路径不是 RSS，是 **HTML → 正文提取**，这块**零依赖可用**：前端原生 `DOMParser` + `text/html`（Tauri webview 有，无需 Rust 侧解析器） |
| 搜索引擎接入 | 无 | 🔴 **最大的不确定项**，见下 |
| 凭据/密钥存储 | `profiles.json` 明文密码 + 0600（`settings.rs:39,367`） | 若需要 API key，**沿用同一套 0600 + update_locked 纪律**，不引入 keyring（新增系统依赖，且与"独立分叉"方向不符） |

#### 4.9.2 🔴 必须先回答的三个问题（这是"稍后详细讨论"的核心）

1. **抓取走哪条路？** 这决定整个组件的形态：
   - (a) 纯 RSS/Atom 客户端 —— 最省，但你已指出"订阅可能不同了"，需要你自己填源，价值有限
   - (b) 调第三方搜索 API（Brave/SerpAPI/Tavily 等）—— 稳定但**要 API key + 可能付费**
   - (c) 直接抓 HTML 做正文提取 —— 免费、无 key，但**搜索引擎会挡机器人**（实测常见 429/CAPTCHA），
     且抓来的第三方页面有 XSS/追踪风险
   - (d) 混合：RSS 打底 + 用户自选的"搜索提供方"（含"打开系统浏览器搜"这个零成本兜底）
   **我的倾向：(d)**，且第一阶段只做 RSS 阅读 + 正文抓取，把"搜索"先实现为
   「按关键词从已有源里筛」而不是「去搜互联网」——后者是持续投入的对抗工程，不该塞进 UI 重构这一轮。
2. **内容存哪儿？** 只存本地 `~/.config/liquidio/feed/`（ SQLite? JSON? 还是仅内存）还是允许同步？
   本地优先的话我倾向**不建数据库**，沿用项目一贯的 JSON + `update_locked` 风格（迁移成本低、可 grep 可手改）。
3. **图片与正文渲染的信任边界**：抓取内容本质是不可信输入，`§4.7.4` 的 CSP 与 sanitizer 必须先落地，
   否则这个组件会把 CSP=null（`tauri.conf.json:27`）的风险从"待办里自己写的内容"
   扩大到"任意第三方网页"。**顺序上 CSP 必须先于 feed。**

#### 4.9.3 本次不做

`feed` 只占一个 `WidgetKind` 注册位 + 一个空实现（或干脆不进注册表），等上面三问定了再展开。
把它排在阶段 7 之后（见 §9）。

---

## 5. 标识与配置域独立 `~/.config/liquidio`（✅ 已落地 2026-12-02）

> **本节性质已变更**：原写作「配置目录迁移」，前提是 liquid 为 hetushell 的分支、需从旧目录搬迁。
> 该前提已作废 —— **liquidio 是独立软件，与 HetuShell 此后互不相关**，
> 故本节记录的是**已落地的独立化事实**，不存在迁移，也**不继承 HetuShell 的任何数据**。
> 下文 `master` 一词均指改造前的基线行为（原 HetuShell 主干），非本仓分支。

### 5.1 后端路径的唯一收敛点

`src-tauri/src/settings.rs:289-294` 的 `config_dir()` 是**唯一的 `join("liquidio")` 源头**，其余全部派生：

```
config_dir() → settings_path:297 / profiles_path:301 / session_path:306 / legacy_session_path:311
            → known_hosts_path:316 / conns_dir:325 / bin_dir:339 → slot.rs:16 的 slots/
```

### 5.2 `config_dir()` 之外的 4 处硬编码（已逐一收口）

| 位置 | 内容 | 现状 |
|---|---|---|
| `cache.rs:48` | `dirs::cache_dir().join("liquidio")` 图片缓存 | ✅ 已独立 |
| `lib.rs:1601` | `temp_dir().join("liquidio_cache")` 连接专属缓存 | ✅ 已独立（`cache_dir` 命令在前端被用于远端图片路径） |
| `bin/liosshx.rs:1556,1560` | 帮助文案里写死 `~/.config/liquidio/conns/` | ✅ 0.0.2 已修：`print_doc()` 改为运行时调 `settings::conns_dir()` 取实际路径，跟随 `XDG_CONFIG_HOME`；取不到时回退 `<配置目录>/conns`（不让 `--doc` 因此失败）。详见 §12 |
| `local.rs:205,643` + 内建脚本 | liossh/liofile 脚本的 PATH 注入与文案 | ✅ 路径来自 `bin_dir()` 自动跟随；脚本内字面量已复核 |
| `settings.rs:690` | 单测里的临时配置目录 `tmp.join("liquidio")` | ✅ 必须与 `config_dir()` 同名，否则 `legacy_file_migrates_and_persists` 读不到自己写的文件 |

### 5.3 ✅ 已落地（2026-12-02 全量改名，含 Cargo 包名）

1. **`tauri.conf.json:5` → `dev.liquidio.app`；`:3`/`:16` `productName`/窗口标题 → `LiquidIO`。**
   代价（不可逆）：应用被系统视为全新软件 —— 桌面图标 / WM_CLASS / 已授权限全部重置。
   ⚠ WM_CLASS 变化会影响现有窗口管理规则（若配了 i3/Hyprland 针对 HetuShell 的规则需为新应用重建）。
2. **Cargo 包名 / lib name 已一并改**（推翻 2026-12-01 的「本次不改」裁定）：
   `Cargo.toml:2` `name = "liquidio"`、`:9` `default-run = "liquidio"`、`:12` `[lib] name = "liquidio_lib"`，
   连带 `main.rs:5` 的 `liquidio_lib::run()`、`bin/liosshx.rs` 的 `use liquidio_lib::…`、
   `Cargo.lock` 自身条目、`src-tauri/tests/*.rs` 的 5 处 `use liquidio_lib::…`。
   理由：独立软件没有「怕牵动既有 CI」的顾虑（原裁定的唯一依据），内部标识留旧名只会成为长期负债。
   二进制名 `hsshx` → `liosshx`（`[[bin]] name` 与文件 `src-tauri/src/bin/liosshx.rs` 同步改）。
3. **内置命令改名规则 = 统一前缀 `h` → `lio`**（不止用户点名的 4 条，同一规则推导）：
   `hssh→liossh`、`hsshx→liosshx`、`hfile→liofile`、`himage→lioimage`、
   `hexit→lioexit`、`hsshprod→liosshprod`、`hctl→lioctl`。
   连带内部标识符：`HSSH_TOKEN→LIOSSH_TOKEN`、`HSSH_TTY→LIOSSH_TTY`、`HSSH_PANE→LIOSSH_PANE`、
   `HSSH_MAX_RETRIES→LIOSSH_MAX_RETRIES`、`hssh_out→liossh_out`、`hsshToken→liosshToken`、
   `hsshProfile→liosshProfile`、`hsshRetries→liosshRetries`、`hsshReply→liosshReply`（含 IPC 命令名 `hssh_reply→liossh_reply`）。
   ⚠ **`settings.json` 的存储键 `hsshProfile`/`hsshRetries` 已随之变为 `liosshProfile`/`liosshRetries`** ——
   因配置域全新（§5.1）不存在旧键需兼容，故无需 serde 别名；若将来要读旧 HetuShell 配置才需要 `#[serde(alias)]`。
4. **改名外溢到用户可见文案，共 4 类**：

| 类别 | 位置 | 处理 |
|---|---|---|
| 内建脚本正文与帮助 | `local.rs:185,205-212,296,301,499,513,591,597`（「仅在 LiquidIO 本地终端内有效」等） | ✅ 已随阶段 1 改完，否则 `liossh`/`lioexit` 报错文案与新品牌不符 |
| 主题显示名 | `themes.ts:35,141`「LiquidIO 暗色（默认）」 | 改；**主题 id `"dark"/"light"` 不动**（是 settings.json 的存储值，改了会让老配置的 theme 字段失配） |
| 窗口标题 / 关于框 / 退出确认 | `index.html:6,45`、`dialogs.ts:46`、`main.ts:1901-1902` | 改 |
| **MIME 与 localStorage 键** | `explorer.ts:13,15` 的 `application/x-liquidio-*`、`explorer.ts:51` 的 `liquidio-explorer-view`、`panelResize.ts:35` 的 `liquidio-panel-*` | ✅ 已一并改。**实测无风险**：MIME 与 localStorage 键在收发两侧都走同一常量（`DND_MIME`/`DL_MIME` 由 `explorer.ts` 导出、`main.ts:14-15` 引入后用于 `types.includes`/`getData`），不存在第二处字面量需同步；localStorage 键随 identifier 切换自然清空，无需迁移 |
| `liofile`/`liossh` 脚本落地的 bin 目录 | 来自 `bin_dir()`，自动跟随 `config_dir()` | 无需单独处理 |

5. **不做任何数据迁移（2026-12-02 裁定）**：liquidio 与 HetuShell 是两个独立软件，此后互不相关。
   - 配置域全新：`~/.config/liquidio` 从零开始，**不读、不复制、不删除** `~/.config/hetushell` 的任何字节。
   - 因此 §5.3-3 提到的 serde 存储键改名无需 `#[serde(alias)]`；`conns/` 租约目录、slot 分配也天然各走各的。
   - 用户若要沿用旧连接项，走既有入口 `profiles_list` 合并 `sshcfg::import()`（读 `~/.ssh/config`）重新导入，
     而不是搬 `profiles.json`。

### 5.4 前端存储

现状只有 3 处 `localStorage`（`explorer.ts:149,233` 视图模式、`panelResize.ts:25,85` 面板比例）。注意：**Tauri 的 localStorage 是按 identifier 隔离的**，改 identifier 后这些值自然清空，无需迁移。

### 5.5 ✅ 与 HetuShell 的关系：两个软件，此后互不相关（2026-12-02 定稿）

结论：**数据面完全隔离。这不是"分支间的兼容问题"，而是两个独立应用的天然边界。**
下表保留的唯一价值，是证明**同一台机器上两者可共存而互不干扰**（老用户不必卸载 HetuShell 即可装 liquidio）。

| 项 | 隔离依据 |
|---|---|
| settings/profiles/session/known_hosts/bin/slots | 全派生自 `settings.rs:289` 单点；liquidio 侧已全部改为 `liquidio`，无残留 `hetushell` 引用（已 grep 确认全仓零命中） |
| **跨进程文件锁** | `update_locked`（`settings.rs:393`）的锁路径是 `path.with_extension("json.lock")` —— **锁跟数据文件走**，两应用不争锁 |
| **slot 分配** | `slot.rs:16` 的 `slots/<N>.lock` 在各自目录下 → 两边都能拿 slot 0，各写各的 `session-0.json`，互不覆盖 |
| 图片缓存清理 | `cache.rs` 的 `sweep()` 只扫自己的 `preview_dir()`，不会误删对方条目 |
| 内建脚本 | `local.rs` 把 `bin_dir()` **追加**（非前置）到本地 shell PATH，脚本运行时才读 `$LIOSSH_TOKEN`；即便从 HetuShell 终端里起 liquidio，PATH 里残留的也是 HetuShell 自己的 `hssh` 系列脚本，各自正确 |
| 已知边界 | `known_hosts.json.lock` 同理跟目录走（`conn.rs:377`），两边 TOFU 互不阻塞 |

**由此产生的三条既定后果（不是 bug，是独立软件的应有语义）**：

1. **`liossh listconn` / `killconn` 看不见也管不了 HetuShell 的连接**。`lease.rs` 走 `conns_dir()`，各在自家目录下。
   这是**期望行为**（两个软件本就不该互相处置进程），但要有预期：同一台服务器可能被两边各占若干连接，任何一边都看不到全局。
   共享 `conns/` 不是选项 —— flock 归属对方进程，共享只会误判死活。
2. **连接项各自独立维护**：不存在"复制后分叉"问题（本来就没复制）。要从头建 liquidio 的连接项，走
   `profiles_list` 合并的 `sshcfg::import()`（读 `~/.ssh/config`）导入即可。
3. **known_hosts 各自一份，互不继承**（§10-O 由此关闭）：liquidio 首次连接任何主机都会走一次 TOFU。
   这是独立软件的正当安全姿态 —— 不接收另一份程序自己没验证过的信任集（`conn.rs:367`：
   「指纹库损坏时不能清空后重新信任，那等于放行中间人」）。
   ⚠ 代价是首次批量确认，操作纪律见 §10-O 的说明。

**两处对旧说法的纠正（已核实）**：
- ❌ 原文写"自动更新链重置"—— **项目没有 updater**（`Cargo.toml`/`tauri.conf.json` 均无）。真实影响是 bundle 文件名随 `productName` 变（`HetuShell_*.deb` → `LiquidIO_*.deb`），**包名不同 → 与 HetuShell 并存安装**，卸载需手动清旧；`.github/workflows/release.yml` 的 `releaseName` 已同步改为 `LiquidIO`。
- ⚠ 易漏点：`lib.rs:1658` 的窗口几何状态 `.window-state.json` 也在 `config_dir()` 下（此处曾踩过 `app_config_dir()` 静默 ENOENT 的坑，见 `:1898` 注释）。因不做迁移，liquidio 首次启动**必然丢窗口位置**（从零开始），这是全新配置域的正常表现，不是缺陷。

---

## 6. 会话快照：新增 `grid` 字段，`SessionLayout` 一字不改

「两棵树」（§3.3）让持久化也变成加法：外层网格是**新字段**，终端树继续用老字段。

```ts
// types.ts:104 的 SessionTab —— 只增不改
export interface SessionTab {
  local: boolean; name: string; profileId?: string | null;
  cwd?: string | null; liosshProfile?: string | null; liosshRetries?: number | null;
  /** 终端区内部的分屏树：沿用现有 SessionLayout（types.ts:99），语义与格式一字不动 */
  layout?: SessionLayout | null;
  /** 新增：外层网格。缺省 = 旧会话，恢复成「单个 primary cell + 其内 layout 那棵树」 */
  grid?: GridSnapshot | null;
}
// GridSnapshot 的 cell：{ role, widget: kind, wmeta }；primary cell 内嵌一个 SessionLayout
```

- **零迁移函数**：旧 `session-<slot>.json` 没有 `grid` 即按「primary 独占整块」解释，
  `layout` 字段继续描述终端分屏 —— 老会话原样打开，观感与今天一致。
- 空格子持久化为 `widget: "empty"`，重启后保留空洞形态（用户摆好的格子不该复活成终端）。
- ⚠ 仍要处理的一处性能债：`snapshotSession`（`main.ts:1839`）现为**串行 await 遍历**，
  `snapLayout` 逐 leaf 发 `resolveLocalCwd()` IPC。两棵树 ⇒ 遍历层数增加，且关窗是
  `await snapshotSession()` 之后才 `win.destroy()`（`main.ts:1910-1913`）。
  改并发 `Promise.all` + 100ms 超时兜底，直接拖慢关闭的是这里。
- `wmeta` 里的组件私有状态（files 的目录、load 的手动覆盖目标）**不进 todos.json 那类用户数据文件**，
  会话只记「哪个格子挂着什么、定位到哪」，不复制组件内容。

## 7. 顶栏菜单

用户要求「顶部菜单也是有背景的，但透明度更低」。落地：

- `#titlebar`（`styles.css:91-96`，现 `background: var(--titlebar-rgba)` 实色 + 36px 高）改为：
  - 高度 40~44px，容纳「网格图标 + 当前 tab 标记 + 分组菜单 + 窗口控制」
  - `background-color` 取**比浮层更高**的 alpha（更不透明=更「低透明」，按用户原话理解为「更实」），但仍带 backdrop-filter → 透出壁纸与下方格子内容
  - ⚠ 按 §1.3，顶栏是**导航层** ⇒ 用 Regular 变体（自适应、保证可读）；它下方是内容层（终端），
    所以顶栏玻璃背后主要是壁纸与终端薄填充，**不是另一层玻璃** —— 不违反「避免玻璃叠玻璃」
  - 作为玻璃的第 9 个作用面加入 `styles.css:223` 的 `:is(...)` 列表；注意该选择器特异性是 (1,0,0)，注释里已警告**绝不能在里面加 overflow**
- ⚠ 记忆条目：`.file-tooltip` 因 `pointer-events:none` 收不到 pointermove，高光跟随只在 5/8 面生效 —— 顶栏同理要确认高光跟随是否需要（本次已改用边缘光路、不跟指针，见 `styles.css:241-246` 的中央光晕移除说明，所以此坑已绕开）
- 菜单内容分组建议：连接（新建/最近）· **标签页**（网格浮层 / 重命名 / 关闭）· 格子（分裂 / 换组件 / 关闭）· 视图（壁纸 / 主题 / 全屏）· 帮助（设置 / 关于）
- 🔴 顶栏需要「当前 tab」的常驻指示（tab 栏没了）。候选见 §10-新D。

---

## 8. 保留清单 vs 改动清单

### 8.1 明确不动（用户的「优秀稳定功能」）

| 资产 | 依据 |
|---|---|
| 全部 48 条 Tauri 命令的**语义**与 `ipc.ts` 契约 | `lib.rs` generate_handler ↔ `ipc.ts` api 一一对应；本次只**增**不减（+6 条 `fs_*`，§4.6.1），既有 48 条签名与行为一字不动 |
| SSH 连接状态机、TOFU 指纹、重连退避 | `ssh/conn.rs`（a41efa8 刚重构完） |
| per-pane Channel、读写半分离、park/unpark | `ssh/pane.rs`、`pane.ts` 的 `resumeChannel`/`unparkFromSsh`（`main.ts:862`） |
| liosshx CLI 与 lease 跨进程可见性 | `ssh/xfer.rs`、`ssh/lease.rs::kill_allowed`（唯一实现点，不动） |
| 五个 OSC（7/1729/1730/1731/1732/1734）+ 双重门控安全模型 | `pane.ts:277+`：`isLocal` + `liosshToken` 校验，**远程主机不得驱动客户端** —— 任何新组件必须复用这套门控 |
| xterm 全部 monkey-patch | `pane.ts:629/664/729/759` 四个 patch 都是实测换来的乱码/闪烁修复 |
| `refit()` 与 resize→SIGWINCH 链路 | `pane.ts:1071`。本次只在末尾**加**一道 MIN_COLS/MIN_ROWS 地板（§4.5.2b），既有判定与 clearSelection 逻辑不动 |
| IME 修复 | `imeGuard.ts`（WebKitGTK CJK） |
| 传输面板状态机 | `transfers.ts` begin/update/complete/fail + armRetry |
| 主题令牌的**结构**与 WCAG 判据方法 | `themes.ts` 的令牌下发机制、`liftToward` 的「材料必须有亮度差」原理保留；⚠ 但 `--mat-hi` 那批系数（0.26/0.34）与四档阴影系数（1.90/1.00/0.70/0.46）**本次作废重定**（§1.1 根因：它们反解的是描边模型，不是曲面反射模型） |

### 8.2 OSC 内建命令的适配（✅ 语义全部不变，只换挂载点）

**纠正本节前一版的说法**：我曾写「`liofile -w` 从浮动变进网格」—— 那与「终端能力不变」
和「保留弹出浮动」两条裁定直接冲突，作废。**五个 OSC（7/1729/1730/1731/1732/1734）的行为、
脚本用法、门控安全模型一律不变**，`-w` 仍是浮动层。要改的只有「往哪儿挂」这一件事：

| 点 | 现状 | 改后 | 影响 |
|---|---|---|---|
| `handleHimage` 的 mount（`main.ts:323`） | `tabs.findPane(pane.id)?.tab.layout.container` | **不变** —— 终端区仍是那个 `Layout`，`layout.container` 照旧存在 | **零改动**（两棵树方案的直接红利） |
| `handleHfile` 的 `-w`（`main.ts:432-486`） | 一次性取 `pane.element.getBoundingClientRect()` 定 fixed 尺寸 | 仍建浮层，但尺寸改挂 **ResizeObserver**（治既有错位缺陷），且走 `mountTo(host)`（§4.6.3） | 小改，顺带修 bug |
| `handleHfile` 的**无参**（切侧栏那条路） | `tab.explorerOpen` + `syncExplorerPanel`（`main.ts:1639`） | 侧栏已删（裁定 C）→ 改为「在当前 tab 的**某个非 primary cell** 里挂 files 组件」；若全局已有本地 files 实例则**跳过去**（I3） | 唯一真正改变的一条，且改的是宿主不是命令 |
| `lioctl_call` / `liossh` / `lioexit` / `dump` | 走 OSC 1734 + 响应文件，归属记 `pane.id` | 完全不动 | 零 —— 控制面在 `Layout`/`Pane` 层，与 Grid 无关 |

⚠ 一个必须保留的安全前提：`liofile` 无参改映射到组件后，**`isLocal` + `liosshToken` 双重门控（`pane.ts:277+`）
一字不动** —— 组件挂载是宿主行为，远程主机仍不得驱动客户端打开任何浮层或组件。

---

## 9. 阶段拆解（每阶段可独立运行、可回退）

> 重排说明：加入 4 个新组件后阶段从 6 个变 9 个。排序原则不变 ——
> **前置依赖优先、不可逆项尽早、每个新组件独立成阶**（组件之间互不阻塞，可插队/搁置）。

| 阶段 | 目标 | 范围 | 验收标准 | 本次不做 |
|---|---|---|---|---|
| **0. 引擎探针** ⏳**P6/P7 已完成，P1/P8/P2/P4/P5 待测** | 拿真实像素结论，不动主线 | `canary/`（进仓库，`./canary/run.sh p6\|p7` 可重跑） | ✅ **P6 通过**：WebGL2 + FBO + 位移采样 + 3 个并发上下文全部成立（§1.6.1）；✅ **P7 通过**：G3 286ms / G1 329ms / G6 440ms 可同步、**G2 787ms 需 Worker**（§1.6.2）。剩余 P1/P8/P2/P4/P5 按 §1.6.3 推进 | GPU hang 会波及全局合成 ⇒ 独立进程跑探针 |
| **1. 标识与配置域独立** ✅**已完成（2026-12-02）** | liquidio 独立配置域（§5） | `tauri.conf.json` identifier+productName+窗口标题、`settings.rs:289` `config_dir()`、`cache.rs:48`、`lib.rs:1601`、`lib.rs:1658` 的 `.window-state.json`（随 config_dir 自动跟随，不复制）、`liosshx.rs:1556,1560` 文案、`release.yml` releaseName、Cargo 包名与 lib name、二进制 `hsshx→liosshx`、内置命令 `h*→lio*` 全套（§5.3-3）、4 类可见文案改名 | 验收标准：代码/配置/CI 全仓 `grep -i 'hetushell\|河图'` 零命中（已确认；本文档内的说明性引用除外）；`cargo check --all-targets` exit 0、`tsc --noEmit` exit 0、`cargo test --lib --bins` 全绿（0.0.2：85 + 28 passed / 0 failed，见 §11）；新机器只建 `~/.config/liquidio`；**`~/.config/hetushell` 未被读写任何字节** | 不做任何数据迁移（两个软件互不相关）；不迁 conns/ |
| **2a. 程序生成壁纸** | 默认背景立起来（无内置图片） | 新 `src/wallpaper.ts`（G1 fBm / G2 warp / G3 superformula / G6 voronoi，OKLab 配色，输出 canvas 纹理）、`types.ts`+Rust Settings（6 字段 §1.5.4）、`dialogs.ts`（壁纸 UI + 换种子）、`index.html` 壁纸层 | 4 个算法都能出图且**同种子同图**；生成耗时实测记录（P7）；换主题自动换配色；`solid` 档与改造前基线观感一致 | G5/G7 后置（高频/需持续算）；不做用户自定义公式 |
| **2b. 材料重做：分层 + lensing** | 修「强光线」，按 Apple 原始定义重做 | `styles.css`（导航层玻璃 vs 内容层薄填充**分离**，删掉终端侧玻璃设想）、`themes.ts`（作废 0.26/0.34 与 1.90/1.00/0.70/0.46 那批系数及推导注释，改 §1.4 新判据）、新 `src/lensing.ts`（SDF 位移场 + WebGL 采样）、Regular/Clear 两变体显式化 | **静息态边缘峰值 ≤ 底色×2.2**（暗色 ≤42，现为 173）；**圆角处亮于直边中段**（横向剖面实测）；交互时才内部发光；导航层有真折射（P6 通过）；内容层无 backdrop-filter | P6 不过则退回边缘光路但仍按新判据；**不做玻璃叠玻璃**（Apple 明令） |
| **3. 两棵树：`grid.ts` + Widget 契约 + 全局唯一** | 外层网格立起来 | 新 `src/grid.ts`（~200 行，自带分割线拖拽）、新 `widgets.ts`（注册表 + `WidgetIndex` 全局索引 + `uniqueKey`/`ownsKeys`）、薄壳 `TermRegion`（转调现有 `Layout`/`Pane`，**`layout.ts` 与 `pane.ts` 零改动**）、Explorer/lioimage 适配器、`main.ts` 装配改双树、`types.ts` 的 `SessionTab` 加 `grid` | 空格子可点击认领；**primary 恒左上且任何拖拽后宽、高各 ≥50%**（拖破吸附回 50%）；非 primary cell 的「+」菜单里**看不到 term**；跨 tab 开第二个 todo 会被引导跳过去；重启后网格还原；`tsc --noEmit` 零 error | 不动 tab 呈现；`panelResize` 暂留；不做组件深度持久化 |
| **4a. 文件面板：后端写能力** | 补 6 类文件系统操作 | 新 `src-tauri/src/fs.rs`（`FsBackend` 统一 trait）+ 6 条新命令（`fs_mkdir`/`fs_rename`/`fs_remove`/`fs_chmod`/`fs_link`/`fs_mkdir_p`）、`ipc.ts`+`lib.rs` 注册、单测（覆盖 `setstat` 序列化那套既有测法 `sftp.rs:467`） | 本地与远程**同一套命令名**两侧都通；失败路径无残留（远端 rename 走临时名+rename）；递归删除有确认+深度/条目护栏 | 不做 `fs_watch`（inotify/远程无等价物） |
| **4b. 文件面板：前端升级** | 目录树/批量/权限/虚拟滚动 | `explorer.ts`（`ExplorerBackend` 扩为 7 方法、树侧栏、面包屑、排序筛选、虚拟滚动、权限编辑器、拖拽 move）、`styles.css` | **同屏两个不同 backend 面板可互拖迁移文件**（本地↔远程）；5 万条目不卡（虚拟滚动）；新建/重命名/删除/chmod 全通 | 不做多标签式文件浏览 |
| **5. Tab 卡片浮层** | 干掉常驻 tab 栏 | 新 `dock.ts`+`thumbnail.ts`（A2 热图，tab 级拼合 §3.2.1）、`tabs.ts`（摘 tab 头 DOM，拖拽迁浮层）、`index.html`（`#tab-bar`→网格图标）、`keybindings.ts`（+`showDock`）、格子编号徽标 ①②③ | 5 个并发输出终端下打开浮层，方向键导航 <16ms/帧，关闭无残留定时器；卡片含**原 tab 标题**；非终端格子画暗色空洞 | 不做 L2 下钻 |
| **6. 顶栏菜单 + 侧栏退场 + CSP** | 收口 UI 范式与安全底线 | 顶栏重排（含「当前 tab」指示 §10-D'）、删 `panelResize.ts`(96) 与两个 `aside`、删 `main.ts:1639-1799`、**`tauri.conf.json:27` 补 CSP**、`liofile` 无参改映射子格、浮层双宿主统一（§4.6.3） | 文件面板只剩「格子」+「`-w` 浮层」两条路径且上传/下载/跟随 cwd 全通；`refreshPanels` 无残留调用点；**CSP 下现有全部 UI 仍正常**（marked/hljs 尚未接入，风险低） | — |
| **7. 待办组件 `todo`** | 第一个非文件类组件 | 新 `src-tauri/src/todo.rs` + `todos.json`(0600+update_locked) + `todo-img/`；前端 `todo.ts`；**接回 marked@18 + hljs@11 为正规 ESM import**；~60 行手写 sanitizer | 快速录入解析 `#分类 !优先级 @截止` 正确；图片可插入（文件面板拖入 / 粘贴 / 选文件）且不内联进 JSON；**sanitizer 拦得住 `<img onerror>` 类样本**（写用例）；j/k/Space 不冒泡到终端 | 不做 WYSIWYG（§4.7.2 理由：避开 contenteditable × WebKitGTK 输入法） |
| **8. 负载组件 `load`** | 自适应远程/本地 | 新 `src-tauri/src/sysinfo.rs`（本机 `/proc` + 远程**一条**聚合脚本）、`exec_capture` 提 `pub(crate)` 复用（勿造第三份，§4.8.2）、`load.ts` 自绘 canvas | primary 为远程连接时自动显示该远程负载、本地时显示本机；切连接立刻重采样并清空历史；**面板不可见时完全停表**；采样失败进 60s 冷却不风暴 | 不做告警/阈值通知 |
| **9. L2 格子导航 + 收尾** | 补齐第二层、做减法 | `dock.ts` 下钻态、`snapshotSession` 并发化（§6）、文档改写（`README`/`liofile-design.md` 增补网格语义）、版本号 | 键盘可从任意格子到任意格子；关窗 flush 不因格子数变多而变慢；全量 `cargo test` + `tsc --noEmit` | 不做格子拖拽换位 |
| **10.（后置）资讯订阅 `feed`** | 等 §4.9.2 三问拍板 | 只预留 `WidgetKind` 注册位 | — | TLS 后端选型、抓取路线 (a)~(d) 未定，**本轮不做** |

**依赖关系（硬）**：`0(P6) → 2b`（折射可行才做 lensing —— ✅ 已通过，此门已开）；
`2a → 2b`（生成器先出图 → 才有纹理可供折射采样）；`3 → 4b/5/7/8`（两棵树与契约先于组件宿主）；`4a → 4b`（写能力先于 UI）；
`6(CSP) → 7/10`（**先收紧再渲染任意文本**，顺序不可换 —— 项目对不可信输入的既有态度见 `local.rs:296` 的 token 门控）。
其余阶段可并行或插队。

> ⚠ **对原「`0 → 2a → 2b`」顺序的修正**：原写法把 2a 排在 P6 之前，隐含假设
> 「先做完壁纸，再验证折射」。但 §1.5.3 要求壁纸输出 canvas 纹理句柄（而非简单 `<div>` 背景），
> 这形态**由 shader 的采样需求决定** —— 若 P6 不通，2a 的那部分设计就白做。
> 现在 P6 已实测通过，该风险已消除；但仍要求 2b 开工前先定 **shader 侧的纹理约定**
> （尺寸、格式、是否 float），再让 2a 按该约定输出，而不是反过来。

**为什么主区域约束放在阶段 3 而不是单独一阶**：I1/I2 改的是 `layout.ts` 的 leaf 与 render 本身，
与 slot 泛化是同一处代码的同一件事；分两阶会让第三阶回头重写 renderNode，反而更贵。

---

## 10. 决策记录与剩余待拍板项

### 10.1 ✅ 已裁定

| # | 事项 | 结论 |
|---|---|---|
| **A** | tab 的组织方式 | **不引入工作区**；tab 概念与 `TabManager`/`Tab` 数据结构、session 格式全部保留，只把常驻 tab 栏换成「顶栏网格图标 + 快捷键唤出的卡片浮层」，卡片含**原 tab 标题（标记）** |
| **B** | identifier / productName / Cargo 包名 | **全改（2026-12-02 已落地）**：`dev.liquidio.app` + `LiquidIO` + Cargo `liquidio`/`liquidio_lib` + `default-run` + 二进制 `liosshx`。<br>⚠ 本条原裁定为「Cargo 包名本次不动」，依据是「怕牵动既有构建脚本/CI」；liquidio 独立成库后该依据不成立，故推翻并一并改完（详见 §5.3-2） |
| **V**（2026-12-02） | **默认壁纸 = 算法生成，不内置图片** | G1 fBm / G2 domain warp / G3 superformula / G6 voronoi 四个生成器；OKLab 主题派生配色；同种子同图；`solid` 档为性能兜底（§1.5） |
| **W**（2026-12-02） | **材料按 Apple 分层原则重做** | 导航层（顶栏/浮层/菜单/弹窗）才是玻璃；**内容层（终端/文件列表/待办/图表）不做玻璃**，用薄填充+透明度；**禁止玻璃叠玻璃**。依据 WWDC25 官方原文（§1.3）。连带 P3 风险消失 |
| **X**（2026-12-02） | **「强光线」判定为缺陷，非风格** | 现边缘峰值 173 / 底色 19 = 9.1×，1px 内掉 110 ⇒ 描边而非曲面反射。新判据：静息 ≤ 底色×2.2、圆角亮于直边、交互才内部发光（§1.4）。旧系数作废重定 |
| **Y**（2026-12-02） | **真折射改走自绘壁纸位移采样** | 壁纸像素已知 ⇒ 用 SDF 位移场 + WebGL 重采样，绕开 WebKitGTK 丢弃 `backdrop-filter:url()` 的限制（§1.2）。仅折射壁纸，不折射终端内容；待 P6 实测 |
| **D** | 缩略图精度 | **A2**（色块热图 + 文字密度），卡片形态；原 tab 标题必须保留 |
| — | 分屏默认产出 | 空格子，菜单首项保留「就地开同连接终端」（我自行决定，未反对即生效） |
| — | 阶段 0 落点 | 独立 canary 工程，不碰主仓；结论写回 **§1.6** 表格再开工阶段 2a |
| **C**（2026-12-02） | 左右侧栏去留（§4.3） | **方案 C**：网格为唯一组织范式，删 `#explorer-panel`/`#remote-panel` 与 `panelResize.ts`；「弹出浮动」能力由统一宿主协议接管（见 F） |
| **F**（2026-12-02） | 文件面板等**保留弹出浮动**能力 | 浮动层与格子**双宿主共存**：组件只认 `mountTo(host)`（§3.3/§4.6.3），同一实例在两宿主间迁移、不新建副本 |
| **G**（2026-12-02） | 组件清单 | `term` / `files`（升级）/ `image` / `todo`（新）/ `load`（新）/ `feed`（后置）；后续 agent、browser |
| **H**（2026-12-02） | **主区域硬约束** | primary slot 恒在左上、恒为 `term`、实测宽高各 ≥50%，拖破即吸附回 50%（§4.5.1 I1/I2） |
| **I**（2026-12-02） | ~~组件唯一性 = `singleton` 布尔 + `uniqueKey`~~ | **已被 R 取代**：去掉 `singleton` 布尔，只留 `uniqueKey`，且作用域从 per-tab 升级为**整个应用**（见下 R）。保留本行只为记录这次收紧 |
| **J**（2026-12-02） | 待办富文本技术路线 | Markdown 双栏 + **接回已在 `package.json` 的 marked@18 / hljs@11**（现为无人 import 的孤儿依赖），零新增前端依赖；WYSIWYG 本次不做 |
| **P**（2026-12-02） | **终端能力不变** | 除 tab 呈现方式外，终端全部既有能力（分屏、park/unpark、liossh/liofile/lioimage/lioexit/dump 控制面、连接回收）**原样保留**。实现上采用「两棵树」：`layout.ts` 240 行 + `pane.ts` 1367 行**零改动**，外面套一层 `grid.ts`（§3.3） |
| **Q**（2026-12-02） | **I1：终端只占主区域** | 终端功能收敛到 primary cell；**其他 cell 一律不能选终端**，「+」菜单在非 primary cell 里不列 term（不是点击报错）。primary 是「角色」不是「类型」，将来主区域可换其他组件时 I1 仍成立 |
| **R**（2026-12-02） | **唯一性作用域 = 整个应用** | 同 `uniqueKey` 全局仅一实例；`files` 按 backend 去重（不同连接可并存）、`image` 按路径集、`todo`/`load`/`feed` 全局单例；已占用时「+」菜单显示「已在 Tab N ①」并可**一键跳过去**（§4.5.3） |
| **S**（2026-12-02） | **`MAX_GRID_DEPTH = 3`，0-based** | 外层网格：0 = 未分割，每选一次 +1 ⇒ 最多 4 cell。`Grid.depthOf` 必须自写 0-based 版、判定写成 `>=`，**不得照抄 `tabs.ts:387` 那对 1-based 的 `depthOf`/`>`**（§4.5.2） |
| **K**（2026-12-02） | 负载采集 | 本机读 `/proc`、远程**一条聚合 exec 脚本**（非 5 次），复用 `exec_capture`、走 spawn_blocking、≥3s 采样、不可见即停表 |

### 10.2 🔴 仍待你拍板

| # | 问题 | 我的推荐 |
|---|---|---|
| **D'** | tab 栏消失后，「当前在哪个 tab」用什么常驻提示？① 顶栏中央显示当前 tab 标题 ② 顶栏小圆点序列（N 个 tab → N 个点） ③ 完全无提示（靠浮层确认） | **①+②**：顶栏左侧「网格图标 + 当前 tab 标题」，右侧紧贴窗口控制前放圆点序列。理由：①单独用看不出总共有几个 tab，②单独用没有可读标记（而你明确要保留标题这个标记位） |
| **E'** | 快捷键：`showDock` 用哪个键位？候选 `` Ctrl+` ``（终端习惯但与 backquote 输入冲突风险）、`Alt+Tab`（系统抢占风险）、`Meta+Backquote` | 待你选；我先不绑，`keybindings.ts` 加动作但默认留空，避免与现有 18 个动作撞键 |
| ~~**O**~~（已关闭） | ~~known_hosts 是否从 HetuShell 继承到 liquidio~~ | **已裁定：不继承**（2026-12-02，随「两个软件此后互不相关」一并定死）。liquidio 是全新配置域，首次连接任何主机都走一次 TOFU —— 这是独立软件的正当安全姿态，不接收另一份程序自己没验证过的信任集。⚠ 代价（首次批量确认）由用户自行承担，不做任何绕过；若日后觉得 TOFU 提示太吵，应改进**提示的信息量**（显示指纹与主机名，让人真读），而不是弱化校验 |
| **T**（新） | 🔴 **终端区内部的分屏上限是否也跟着收到 3？** | 现按**不动、保持 `MAX_SPLIT_DEPTH=5`** 实现，依据是你确认的「终端目前具备的能力不变」。若要统一成 3，改动只是 `tabs.ts:379` 一个常量 + `:422` 一句文案，随时可切 —— 但需明说：**那是终端能力的一次收缩**（现在能叠到 5 层终端） |
| **U**（新） | `splitRight`/`splitDown` 是否按焦点宿主分派（终端→Layout、组件→Grid）？ | **分派**（§3.4）：少记一套键、手感一致；代价是设置界面那两条说明要改成「切分（终端/选区按焦点）」。备选是新增 `gridSplitRight/Down` 两个独立动作，职责更清楚但要多记两键 |
| **N**（新） | feed 的三个开放问题（§4.9.2：抓取路线 / 存储形态 / TLS 选型） | **本轮不做**，等 §4.9.2 逐条讨论；阶段 10 只占注册位。注意硬约束：**CSP 必须在阶段 6 落地**，否则 feed 无法安全上线 |

另外两个我自己决定推进（除非你反对）：
- 浮层**先只做 L1（tab 级）**，L2 格子下钻推到阶段 6 —— 因为阶段 4 就要用浮层替换 tab 栏，而格子导航不影响替换能否成立
- `#tab-bar`（`index.html:59`）与 `styles.css:132-160`、`:304 .single` 一起删除，不做「可切回 tab 栏」的开关：两套呈现并存会让 `tabs.ts` 的 label 截断逻辑（`:99/:120/:328`）需要同时伺候两个宿主，长期是负债

---

## 11. ✅ 测试基线（0.0.2 已全绿）

`cargo test --lib --bins` 现为 **85 + 28 passed / 0 failed**。
改名后（0.0.1）曾有一个红灯 `ssh::sftp::tests::dummy_default_would_truncate_file`，
已于 0.0.2 根治，记录如下以免重犯。

### 11.1 原缺陷：一条守不住任何东西的「假防线」

原用例（`sftp.rs`）断言：

```rust
let attrs = FileAttributes { permissions: Some(0o755), ..Default::default() };
assert_eq!(attrs.size, Some(0));          // ← 恒失败：Default 的 size 是 None
assert_ne!(flags & 0x01, 0, "...");       // ← 同上，永不成立
```

**根因**（`russh-sftp-2.4.0/src/protocol/file_attrs.rs`）该 crate 有两个**语义截然不同**的构造器：

| 构造器 | 字段 | 序列化出的 flags |
|---|---|---|
| `empty()`（== `Default::default()`） | 全部 `None` | 无 SIZE/UIDGID/ACMODTIME |
| `dummy()` | `size/uid/gid/atime/mtime` 全为 `Some` | 含 SIZE\|UIDGID\|ACMODTIME |

原作者把 **`dummy()` 的语义错套到了 `Default` 上**，于是该用例既恒失败、
又守不住它声称要防的回归方向 —— **假防线**，且它旁边那条注释
（「Default 是 dummy attrs（size=Some(0) 等）」）正是错误认知的源头。

### 11.2 修法（0.0.2）：拆成两条各自成立的用例

1. **`dummy_attrs_would_truncate_file`** —— 用真正的错误构造器 `dummy()` 作对照，
   断言 `size == Some(0)` 且 flags 必含 SIZE(0x01) 与 ACMODTIME(0x08)。
   这才真正锁住「若有人把 `attrs_with_mode_only` 写回 `..dummy()`，远端文件会被截断为 0」。
2. **`default_attrs_carry_no_size_flag`** —— 锁住库的真实语义：`Default` 全为 `None`，
   flags 恰为 `0x04`。防止将来有人再按旧注释改回去。

同时订正了 `set_metadata_attrs_only_carries_permissions` 里那句错误注释
（原文「Default 是 dummy attrs」），改为明确区分 `empty()`/`Default` 与 `dummy()`。

> ⚠ 仍要记住：`src-tauri/tests/*.rs` 两个 e2e 需本机 2222 端口 sshd，
> 当前环境未跑。故「本地全绿」从来不等于完备。

---

## 12. 0.0.2 的另一处修复：`liosshx --doc` 不再写死配置路径

`print_doc()` 原先把租约目录写死为 `~/.config/liquidio/conns/`。问题不在功能、
而在**帮助文本可能说错话**：`config_dir()` 跟随 `XDG_CONFIG_HOME`，
一旦该变量非默认值，用户照抄 `--doc` 里的 `grep` 示例会得到 No such file。

修法：`print_doc()` 开头调用 `settings::conns_dir()` 取实际路径（该函数本就是 `pub`，
注释写明「pub 是因为 liosshx bin 只能通过库 crate 访问路径」）。
`--doc` 是纯打印路径，取不到目录时回退 `<配置目录>/conns`，**不让它因此失败**。

实测：默认 XDG 下输出 `/home/<user>/.config/liquidio/conns`；
`XDG_CONFIG_HOME=/tmp/xdg-verify` 时正确跟随为 `/tmp/xdg-verify/liquidio/conns`。

---

## 附 A：改动规模预估（按全部裁定后）

| 单元 | 现状 | 预估 | 说明 |
|---|---|---|---|
| `pane.ts` | 1367 | **1367 + ~10** | 仅 `refit()` 末尾加 MIN_COLS/MIN_ROWS 地板（§4.5.2b）；`TermRegion` 写在 grid 侧，不回改 pane |
| `layout.ts` | 240 | **240（零改动）** | 两棵树方案下它就是终端区，`renderNode`/`attachDrag`/`depthOf` 全部原地有效（§3.3） |
| 新 `grid.ts` | — | ~200 | 外层网格：cell/split 两态、自带分割线拖拽（从 `layout.ts:147` 同构改写）、I1/I2 收敛、`depthOf` 0-based |
| `tabs.ts` | 579 | ~450 | **不重命名**；删 tab 头 DOM 与拖拽宿主（~90 行迁 dock），`activate`/`gcConnections`/`setBanner`/label 三件套不动 |
| `explorer.ts` | 505 | ~900 | 写操作 + 目录树 + 虚拟滚动 + 权限编辑器（阶段 4b，**新组件里最大的一块**） |
| 新 `widgets.ts` | — | ~200 | 注册表（uniqueKey/ownsKeys/primaryOnly）+ `WidgetIndex` 全局索引 + 契约 |
| 新 `dock.ts` + `thumbnail.ts` | — | ~400 | L1 优先，A2 热图 tab 级拼合 |
| 新 `todo.ts` | — | ~600 | 列表 + 详情 + 快速录入语法 + markdown 双栏 + sanitizer(~60) |
| 新 `load.ts` | — | ~300 | 自绘 canvas 折线 + 环形缓冲 + 停表 |
| 新 `src-tauri/src/fs.rs` | — | ~350 | `FsBackend` 统一本地/远程 6 类写操作 + 单测 |
| 新 `src-tauri/src/todo.rs` | — | ~120 | todos.json（0600 + update_locked）+ 图片落盘 |
| 新 `src-tauri/src/sysinfo.rs` | — | ~250 | /proc 读取 + 远程聚合脚本 + 缓存节流 |
| `main.ts` | 2423 | ~1750（阶段 6 后） | 117 处 `tabs.` 几乎不改；删 `1639-1799` 面板同步 + `432-486` overlay 定位 |
| `styles.css` | 2586 | ~3300 | 壁纸层 + **导航层玻璃/内容层薄填充分离**（§1.3）+ 卡片/空格子/组件样式；终端侧不加玻璃故比上一版少 |
| 新 `wallpaper.ts` | — | ~350 | 4 个生成器 + OKLab 插值 + 种子 + 亮度压缩 |
| 新 `lensing.ts` | — | ~200 | SDF 位移场 + WebGL shader + 纹理管理（P6 通过才做） |
| `ipc.ts` / 命令数 | 48 | **54**（+6 条 fs_*） | 首次突破「48 条不动」—— 新增的是文件系统写能力，不是终端契约变更 |
| 删除 | — | `panelResize.ts`(96) + 两个侧栏 `aside` 及其同步逻辑（~160 行） | §4.3 方案 C |

**净结论（第二次更新，两棵树方案后）**：`layout.ts` 与 `pane.ts` 从「要大改」变成「零改动 / 加 10 行」，
省出的预算几乎正好抵掉新增的 `grid.ts`。总规模没变，但**风险结构明显改善**——最成熟、最难测的两块
代码退出改动面，新增部分是一个可独立测试的小文件。工作量重心仍在
**「文件面板写能力（4a/4b，~1250 行）」**——它是唯一需要动后端契约、且必须做权限与失败回滚的部分。
建议**把 4a 单独评审一次**再开工：6 条新命令里 `fs_remove(recursive)` 与 `fs_rename`（覆盖语义）
是本分支仅有的"能毁用户数据"的操作，值得先把确认与护栏设计定死，而不是边写边补。

---

## 附 B：壁纸素材生产（2026-12-02 实验记录）

背景：§1.5 原计划用「分形算法生成自然景观」作默认壁纸。**该路线经 7 轮迭代后判定失败**，
转向「确定性渲染」的两条新路。本节记录事实与结论，避免重复投入。

### B.1 分形风景：7 个版本全部失败（结论：放弃）

| 版本 | 架构 | 失败点 |
|---|---|---|
| v1 | 俯视高度图着色 | 像细胞斑块，不像地形 |
| v2 | + hillshade + 湿度 | 有地图感但海占比过高、观感沉闷 |
| v3 | 1D 山脊剪影 | 尖锥、毛刺 |
| v4 | 2× 超采样 + 丰富元素 | 竖向条纹 |
| v5 | 纹理改各向同性 | 条纹仍在 |
| v6 | lit 横向低通 + 近景 | 条纹仍在 |
| v7 | 高度场 + 法线光照（架构正确） | 透视映射写错，整屏黑 |

**根因（经 A/B 受控实验确认）**：前六版都用「逐列扫描线填充」——先算每列顶线 `tops[x]`，
再从顶线向下填色。只要着色量依赖 `tops[x]`（雪线位置、受光、纵向渐变起点），
相邻列就差 1px，而填充是纵向整片 ⇒ **相邻列一亮一暗 = 竖条纹**。
低通 `tops`、低通 `peakRel`、低通 `lit` 都只能减弱不能根治，因为**量的定义本身是逐列的**。

v7 换成正确架构（每像素求世界坐标 → 采高度场 → 求法线打光）后条纹问题消失，
但透视/深度映射写错导致整屏黑。**判定：这超出「无实时预览下逐版试错」的可收敛范围，放弃。**

### B.2 竖排经典页：可用（8 张素材）

确定性渲染，无审美试错成分。技术要点：

- **字体**：华文行楷（`STXingkai`，标题）/ 华文楷体（`STKaiti`，正文）/ 霞鹜文楷 —— 本机已装
- **竖排**：`writing-mode: vertical-rl` + `text-orientation: upright`，容器 `flex-row-reverse` 自右向左排列
- **不溢出**：列高受容器约束（`height:100%`），正文由 JS 按可用高度与标点切成多列（`perCol` 装箱），
  **绝不依赖固定字数**
- **水墨山的关键坑**：SVG 作为独立文档/图层时**取不到页面的 CSS 变量**（`fill="var(--ink)"` 静默失效），
  必须用 `currentColor` 继承父元素 `color`，或写显式颜色值
- **朱印**：不能压字；`classic` 版式放左下，居中/卷轴版式放右下
- **主题**（8 个）：ink 宣纸墨 / night 夜墨 / bronze 青铜 / snow 雪白 / indigo 靛青 /
  cinnabar 朱砂 / bamboo 竹青 / ochre 赭石
- **版式**（3 种）：classic（左图右字）/ center（居中）/ scroll（横卷留白）

产出：`/tmp/wallpaper-gallery/vertical/`（8 张 1920×1200）。

### B.3 数理科学海报：可用（6 张素材）

- **工具链**：KaTeX 0.19.1（`npm install katex`，已验证可装）。KaTeX 输出是带精确排版的 span 树，
  chromium 截图即得矢量级清晰度，**不需要 MathJax 的运行时**
- **渲染**：`chromium --headless --screenshot`，1920×1200
- **主题**（4 个）：void 深空蓝 / paper 象牙纸 / graphite 石墨 / cyan 青蓝
- **版式**：单式特写 / 方程墙网格 / 公式 + SVG 图示
- 产出：`/tmp/wallpaper-gallery/math/`（6 张）

### B.4 工具链（已验证可用）

```
chromium / google-chrome     —headless --screenshot 出图
inkscape                     SVG→PNG
convert / magick             ImageMagick
Noto Serif CJK / 思源黑体     系统中文字体
华文行楷 STXingkai            水墨风关键字体
霞鹜文楷 LXGW WenKai
katex@0.19.1                 公式排版（npm）
```

### B.5 待定

- 数学/物理与竖排两条路线**哪条深入**（用户未定）
- 是否做分子结构图（苯环/DNA/C60/咖啡因，几何完全确定，把握较大）
- 目标分辨率：当前 1920×1200；若作默认壁纸需确认是否要 2560×1600 或 3840×2160
- **素材与产品的关系**：用户明确「先做素材，足够好才用」，故本阶段**不改 `liquid` 的代码**
