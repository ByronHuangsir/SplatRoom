# V4：WebGL2 主线排序回归根因 —— GLSL `gsplatCenter` 漏设 `projMat11`（2026-12-14）

> 升级到 playcanvas 2.24.3 后，`verify-sort-order --gpu=both` 的 WebGL2 侧 6 项全挂
> （画面红蓝混杂、lit 只有 57%~94%），而 WebGPU 侧 6 项全过。
> 根因不是排序，是我们的 **GLSL 孪生漏了 2.24.3 新字段**。

## 0. 现象与误导

- WebGL2 主线（渲染排序夹具 `dist/sort-regress-coplanar.ply`）：
  elev=90 `lit 67.6% red 37.1% blue 60.9%`，elev=-90 `lit 57% red 37.9% blue 58.3%`，
  期望分别是纯蓝 / 纯红。
- WebGPU 主线（`?gpu=webgpu&unified=0`）与 WebGPU unified 都是 100% 纯色。
- 诊断探针证明**排序本身没问题**：
  - `sorter.orderData` 与 GPU 的 order 纹理逐元素一致（`_tmp/probe-v4-webgl2-sort.cjs`、
    `_tmp/probe-v4-webgl2-gl.cjs`：CPU 首 10 个 id == GPU readPixels 首 10 个 id）；
  - order 纹理在相机移动后确实在重新上传（R32UI、1096×1095）；
  - 编译出的 GLSL 顶点着色器确实有 `initSource` + `texelFetch(splatOrder, ...)`。
  所以不是"排序冻结 / 顺序没传到 GPU"。

## 1. 根因

playcanvas 2.24.3 的 `SplatCenter` 结构体新增了 `float projMat11;`
（`glsl/chunks/gsplat/vert/gsplatStructs.js`），引擎的 GLSL `gsplatCorner.js` 现在按

```glsl
vec2 focal = viewport_size.xy * vec2(center.projMat00, center.projMat11);
```

逐轴算雅可比（与 WGSL 同步改）。我们覆盖了 GLSL 的 `gsplatCenterVS`
（`src/shaders/splat-shader.ts` 的 `gsplatCenter`），它只写：

```glsl
center.projMat00 = matrix_projection[0][0];
```

**没有写 `center.projMat11`** —— `center` 是 `inout SplatCenter` 参数，该字段是未初始化的。
结果：纵向 focal/Jacobian 是垃圾值/0 ⇒ 协方差投影退化、`gsplatFootprintSmallerThan`
最小像素剔除按错误判别式剔除大量高斯 ⇒ 覆盖残缺、画面红蓝混杂。

> 同一轮的 WGSL 孪生已经在 `6fff4f1` 补了 `center.projMat11`，GLSL 这份被漏掉。

## 2. 修复

`src/shaders/splat-shader.ts` 的 `gsplatCenter` 里补：

```glsl
center.projMat11 = matrix_projection[1][1];
```

（与 WGSL `gsplatCenterWGSL` 完全对齐。我们**不**覆盖 GLSL `gsplatCornerVS`，引擎自带的
新版 corner 会自动按 `projMat11` 计算；所以只需补 center 的产出。）

## 3. 验证（2026-12-14）

| 项 | 修复前 | 修复后 |
|---|---|---|
| `verify-sort-order --gpu=webgl2` | 0/6（6 FAIL） | **6/6 PASS** |
| `verify-sort-order --gpu=both` | WebGPU 6/6 + WebGL2 0/6 | **12/12 PASS** |
| webgl2 主线探针（test-model.ply 非背景像素） | 29.0% | **46.4%**（与 WebGPU 主线 46.3% 对齐） |
| webgpu unified / webgpu 主线 | 47.4% / 46.3% | 47.4% / 46.3%（不变） |

`npx tsc --noEmit` / `npx eslint src/shaders/splat-shader.ts` / `npx rollup -c` 均 exit 0。

**教训**：升级 playcanvas 时，WGSL 与 GLSL 两份手写 chunk 必须成对检查；
改了引擎结构体字段（`SplatCenter.projMat11`）后，两份 `initCenter` 都要赋值。
