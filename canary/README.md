# canary — 视觉方案的引擎探针

这里放的是 `liquid-design.md` §1.6「阶段 0 实测清单」的探针代码。
**它的作用不是产品功能，而是在动主线代码之前，先在目标引擎上拿到真实读数。**

## 为什么必须用 MiniBrowser（而不是 chromium）

目标是 **WebKitGTK**。不同引擎对 WebGL、`backdrop-filter`、`OffscreenCanvas` 的支持差异很大，
用 chromium 测出来的结论对本项目无效。本机路径：

```
/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser
```

## 为什么结果要靠页面 POST 回传（而不是截图）

在没有窗口管理器的 X session 里（本项目探针环境就是），MiniBrowser 的窗口只有 10×10
且未真正映射 —— `import -window` 取不到页面内容。所以 `serve.py` 起一个本地 HTTP 服务，
探针页跑完把结果 `fetch` 回来落盘。**截图这条路在这里是走不通的**，不要浪费时间重试。

## 用法

```sh
./canary/run.sh p6     # WebGL 位移场折射（lensing）可行性与帧成本
./canary/run.sh p7     # 四个壁纸生成器的真实耗时 + Worker/OffscreenCanvas 可用性
```

结果写到 `canary/probe-result.json`（已被 `.gitignore` 忽略，可随时重跑）。

可用 `DISPLAY=:N ./canary/run.sh p6` 指定 display。

## 探针清单与当前结论

| 探针 | 内容 | 结论（WebKitGTK 2.54.3） |
|---|---|---|
| **P6** | WebGL2 上下文 / FBO 渲染到纹理 / SDF 位移场重采样 / 多上下文共存 / readPixels | ✅ **通过**。WebGL2 + `Apple GPU`、`MAX_TEXTURE_SIZE=16384`、FBO 完整、位移前后 CPU 开销无差异、额外 3 个上下文均成功、无上下文丢失 |
| **P7** | G1 fBm / G2 domain warp / G3 superformula / G6 voronoi 的生成耗时 | ✅ **通过**。G3 286ms、G1 329ms、G6 440ms、**G2 787ms**（1920×1200）⇒ G2 必须放 Worker |

完整读数与解读见 `liquid-design.md` §1.6。

## 已知的测量局限（重要，别把探针当免测依据）

P6 里用 `gl.finish()` 测帧成本，但 WebKitGTK **没有真正阻塞到 GPU 完成**
（所以 `msLens == msNoLens == 1ms`，好得不合理）。这意味着该读数只证明
**没有 CPU 侧开销暴涨**，**不能**据此宣称「60fps 动画下依然 1ms」。
真实帧成本要在连续动画中测（滑条拖动、壁纸漂移），属于 2b 阶段的验收项。

## 新增探针的约定

- 一个探针一个 `gen_pN.py`，用 Python 生成 HTML（**不要手写 HTML 里嵌 CSS 百分号**，
  用生成器可以避免 printf/sed 破坏 `%` 与引号——这是踩过的坑）
- 页面跑完必须 `fetch("/probe-result.json", {method:"POST", body})`
- 结果结构：`{ ok: bool, q: {...读数}, notes: [...] }`
- 读数要能被机器判读（数字 + 单位），不要只写「看起来正常」