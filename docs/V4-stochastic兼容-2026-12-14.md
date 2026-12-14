# V4 stochastic 模式兼容（2026-12-14）

> 对应 `docs/V4-起始状态与升级前置-2026-12-14.md` §5 新增验收项
> "stochastic 运动帧不出脏帧"，以及 `docs/上游对齐-SuperSplat3.10.2与playcanvas2.24.3-2026-12-14.md` §2.2。
> 本轮**没有**在应用里驱动 stochastic（它仍是 opt-in 的引擎开关），只修掉了打开它时的编译失败，
> 并给统一片元补了抖动通路；默认画面/性能不受影响。

## 0. 打开 stochastic 时原来的故障

引擎 2.24.3 的 hybrid 渲染器在 `scene.gsplat.stochastic = true` 时会：

- 材质 define：`GSPLAT_STOCHASTIC` 开、`DITHER_NONE` 关、`STD_OPACITY_DITHER = BLUENOISE`；
- blend 改成 `BLEND_NONE`、`depthWrite = true`；
- 投影器 `sortKey = splatId`；`prepareRenderView` 跳过排序，`sortedIndices = projector.sortKeys`；
- 顶点 varying 从 `id: f32` 换成 `stochasticId: u32`；
- 默认片元调 `opacityDither(alpha, stochasticId * 0.013)`，通过后把 alpha 设 1（不透明）。

我们的统一顶点（`src/shaders/unified-shaders.ts`，引擎 `gsplatHybridVS` 的拷贝）里，只有
**探针烘焙分支**（`SR_VS_COVER > 0.5`）还在无条件写 `output.id = 0.0`：

```
Dawn: struct member id not found   (line 320, output.id = 0.0)
=> 顶点模块无效 => CreateRenderPipeline 返回无效管线 => 整帧 0%
```

实测（`_tmp/probe-v4-wgsl-errors.cjs`，`STOCHASTIC=1`，真实 WebGPU）修复前：
shader error 1、pipeline error 1、non-bg **0%**。

## 1. 改动（只对 stochastic 分支生效）

`src/shaders/unified-shaders.ts`：

1. 顶点探针分支改成与主路径一致的二选一：

```
#if defined(GSPLAT_STOCHASTIC) && !defined(DITHER_NONE)
    output.stochasticId = 0u;
#elif !defined(DITHER_NONE)
    output.id = 0.0;
#endif
```

2. 统一片元声明 `stochasticId` varying（与顶点同名同类型、flat either），并在最终输出前加
   stochastic 抖动：

```
let srSid = f32(stochasticId) * 0.013;
let srNp = pcPosition.xy + vec2f(srSid, srSid * 1.6180339);
// interleaved gradient noise（与引擎 opacityDither 的 IGN 公式同源）
noise = pow(fract(magic.z * fract(dot(srNp, magic.xy))), 2.2);
if (a <= 0.0 || a < noise) discard;
a = 1.0;            // BLEND_NONE：通过的点写不透明色
```

不依赖 `blueNoiseTex32` 的自动绑定（自定义片元的 `shaderDesc` 不保证那套 texture/sampler 被注入）；
IGN 是引擎 `opacityDither` 里已有的同族公式（`STD_OPACITY_DITHER == IGNNOISE`）。

所有新增代码都在 `#if defined(GSPLAT_STOCHASTIC) && !defined(DITHER_NONE)` 内，默认路径零变化。

## 2. 验证（真实 WebGPU，`test-model.ply`）

| 项 | 修复前 | 修复后 |
|---|---|---|
| `scene.gsplat.stochastic = true` 编译/校验错误 | shader 1 / pipeline 1 | **0 / 0** |
| stochastic 非背景像素 | 0% | **14.7%** |
| 默认 unified 非背景像素 | 47.4% | **47.4%**（最终构建复测确认） |
| 默认 WebGPU 主线 / WebGL2 | 46.3% / 46.4% | **46.3% / 46.4%**（最终构建复测确认；stochastic 分支不参与编译） |

`npx tsc --noEmit` / `npx eslint src/shaders/unified-shaders.ts` / `npx rollup -c` 均 exit 0。

> 14.7% 与默认 47.4% **不能直接对比**：stochastic 是 BLEND_NONE + 深度写入 + 按 alpha 抖动，
> 覆盖/亮度语义本就不同（引擎默认材质同一模式也会如此）。观感是否可接受（尤其运动帧）
> 需要真实相机运动与肉眼验收；本轮只证明"不再整帧 0%、管线合法"。

## 3. 仍未做

- 应用里**没有**把 `scene.gsplat.stochastic` 接到运动期（`motion-quality.ts` / 相机运动判定）；
  当前仍走 Patch 7/16 的排序复用路径。是否启用 stochastic 是产品/观感裁决。
- 若启用：需要把 `stochasticId` 的抖动观感与默认蓝噪声实测对比、确认运动/静止切换时不出现
  "硬边/闪烁/深度跳变"，并重跑本轮的排序/选区/导出套件。
