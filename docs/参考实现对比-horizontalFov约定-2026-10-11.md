# 参考实现对比：必须照搬 `horizontalFov` 约定（2026-10-11）

## 一句话

拿任何**外部参考实现**（引擎默认材质、SuperSplat、自建基线页）与 SplatRoom 做逐像素/统计对比时，
**必须连同 `camera.horizontalFov` 一起照搬**。只抄 `fov` 数值会让整幅画面被缩放 1.67–1.78×，
由此得出的"覆盖率差/足迹差/投影放大/饱和度差"**全部是测量假象**。

## 机制

- `src/camera/camera.ts` 第 894 行：`this.camera.horizontalFov = width > height;`
  ⇒ **横屏时 `camera.fov` 是"最大轴的 fov"，即横向 fov**。
- `src/splat/gpu-projection.ts` 第 9-11 行的注释早已警告过同一件事：
  *"the app drives the camera with ASPECT_MANUAL and sets `horizontalFov` whenever the render target
  is wider than it is tall, so the fov has to be passed on with that flag. Treating it as a vertical
  fov scales the whole …"*
- 实测（同一模型、同一相机位置/朝向、`fov=75`、同一 960×540 帧）：

| | `m00` | `m11` | 比值 |
|---|---|---|---|
| SplatRoom（`horizontalFov = true`） | 1.303225 | 2.174874 | — |
| 参考页（PlayCanvas 默认竖向 fov） | 0.733064 | 1.303225 | **m00 ×1.7778 / m11 ×1.6688** |

  `m00 = 1/tan(37.5°)` 说明 app 侧把 75° 当横向；参考侧 `m11 = 1/tan(37.5°)` 说明它当竖向。
  横向 1.7778 = 参考页长宽比、1.6688 = app 长宽比，两者都是"整幅缩放"而非足迹差异。

## 踩过的坑（本轮被这个假象引偏的全部结论，均已作废）

1. "我们的高斯屏幕足迹比引擎默认大 1.24×、面积 1.54×" —— 假象。修掉后外接框/覆盖率/框内填充率
   全部吻合到 0.1% 以内（815×540 vs 815×540；43.70% vs 43.76%；51.47% vs 51.54%）。
2. "整幅投影被放大 1.27×" —— 同一假象的另一种表述。
3. 由 (1) 推出的"按紧致版改着色器（补 `clipCorner` / `alphaClipForward` 丢弃）"方向 —— 依据不成立，
   相应改动已撤销（见下）。
4. "饱和度偏高 20–24%" —— 一度由**背景口径**造成（app 的 `render.offscreen` 清成黑，
   参考页当时清成 40 灰；"与背景差 > 24 才算覆盖"的判据在两种背景下并不对称）。

## 正确做法（可复现的验收标尺）

- 驱动脚本：`_tmp/probe-fixture-footprint.cjs`（读 app 的模型世界变换 + 相机世界变换 + `horizontalFov`
  + 剔除阈值，整套照搬到参考页；两侧都统计归一化外接框/覆盖率/框内填充率/平均亮度/饱和度）。
- 参考页：`dist/ref-engine.html`（**打包前必须删除**，见下面的清理清单）。它只用引擎 + 引擎默认高斯
  材质，用引擎自带的 PLY 解析器（`framework/parsers/ply.js`）直接加载 `.ply`，不需要 splat-transform。
  关键入口：`__setModel / __setCamera(…, fov, ortho, orthoHeight, hfov) / __alignTo / __setThresholds /
  __rawPixels / __makeStats / __scaleStats / __proj / __state.modelPath`。
- **页面缓存**：改完页面要换文件名（如 `ref-engine2.html`）或确认服务端内容，浏览器可能仍用旧版本；
  一律带 `&v=<timestamp>`。
- **模型参数**：每次都要回读 `__state.modelPath` 确认参考页加载的是预期模型（曾被缓存导致它一直加载 5M 模型，
  而 `__state.numSplats` 这个字段**不可靠**，不能当判据）。
- **app 侧陷阱**：
  - 5M 模型作为**首个导入**会永久卡住（先导一个小夹具再导即可，约 11 秒完成）；
  - 探针里 `page.evaluate` **不要返回 promise**（返回会等到导入完成，卡死到 `protocolTimeout`）；
  - app 每帧会把系统的剔除阈值写回材质，手动改 `gsplat.minPixelSize` 会被覆盖
    （探针里要改请走 `__SPLATROOM_MIN_PIXEL_SIZE__`，否则会得到"阈值无效"的错误结论）；
  - 离屏渲染无累积（连续 5 次 `render.offscreen` 统计逐位相同），不必为此加清帧。

## 修正后的真实差异（同几何、同剔除、同背景、同帧尺寸）

| | 外接框 | 覆盖率 | 框内填充率 | 平均亮度 | 饱和度 |
|---|---|---|---|---|---|
| SplatRoom | 815×540 | 43.70% | 51.47% | 74.99 | 0.7871 |
| 引擎默认材质 | 815×540 | 43.76% | 51.54% | 98.05 | 0.5999 |
| 比值 | 1.000 | 0.999 | 0.999 | **0.765** | **1.312** |

**几何一致（0.1% 内），剩下的只是颜色/alpha 管线上的"亮度 −23.5% / 饱和度 +31%"** —— 这才是
"色调/透明度与 SuperSplat 不同"的有效量化，也是后续唯一需要拨的方向。

已排除：调色链（默认全中性：`saturation=1`、`contrast=0`、`highlights/shadows=0`、
`clrScale=[1,1,1,1]`、`clrOffset=0`、曲线关、`uEffectFade=1`）、混合模式
（app = `BLEND_PREMULTIPLIED`=4，对预乘输出正确；`BLEND_NONE`=3 是引擎**模板** `_material` 的值，
那个模板直接用会抛 `vertexGLSL`，不能当运行时参照）、剔除阈值（两侧同为 `minPixelSize=2`、
`minContribution=3`）、AA（`GSPLAT_AA` 主线两侧都未定义）、数据（PLY 与 app 资源的
`mean exp(scale)` 逐位一致：0.0426/0.0353/0.0390）。

## 探针残留清理清单（打包前必做）

`dist/ref-engine.html`、`dist/ref-engine2.html`、`dist/playcanvas.mjs`、`dist/user-6k-41900.ply`
（最后一次已清理；后续再跑参考页会重新生成，务必再删。）

## 追加教训（2026-10-11 第二次踩到）

**跨实现对比必须每次回读参考页自身的状态**，不能只看"页面代码里有这段"。同一个 app 位姿下，
参考基线页两次运行给出 `meanLum=74.31` 与 `meanLum=98.05`（饱和 0.79 vs 0.60）——
后者曾被当成"app 偏暗 23.5% / 偏饱和 31%"的证据，**是错的**；两侧状态取证后复测，
app 与引擎默认材质一致（覆盖 43.70% vs 43.69%、亮度 74.99 vs 74.31、RGB 差 <1.5%）。

必查项：`__state.modelPath`（加载的是哪个模型）、`__state.numSplats`、页面传来的 `mp/mc`、
`__proj()`（m00/m11/horizontalFov）。任一不符就整轮作废。
