# V4 显式设置引擎 splatBudget（2026-12-14）

> 对应 `docs/V4-起始状态与升级前置-2026-12-14.md` §4 附注、`docs/上游对齐-SuperSplat3.10.2与playcanvas2.24.3-2026-12-14.md` §4 第 4 条。

## 0. 问题

playcanvas 2.24.3 把 LOD/预算体系换代后：

- `scene/gsplat-unified/constants.js`：`SPLAT_BUDGET_DEFAULT = 1e6`；
- `scene/gsplat-unified/gsplat-params.js`：`_splatBudget = SPLAT_BUDGET_DEFAULT`（2.21.3 是 `0` = 不限）；
- `framework/components/gsplat/component.js:185`：组件级 `splatBudget` setter 是空函数、getter 恒返回 0（**静默失效**）。

本项目的导入预算（`core/splat-tier.ts`）与 LOD（`lod/`、`scene.ts` 的 browseBudget）自己管；
引擎这层若保持 1e6 默认值，大模型在 unified 通路上可能被引擎按 100 万颗预算静默裁点。
组件级 API 又不会报错，容易查很久。

## 1. 改动

`src/scene/scene.ts`：

- 新增 `private static readonly ENGINE_SPLAT_BUDGET = 1e8;`
- `Scene` 构造函数里 `new PCApp(...)` 之后（`GSplatComponentSystem` 已在 `app.init` 中建好
  `scene.gsplat`）：

```ts
const engineGsplat = (this.app.scene as any).gsplat;
if (engineGsplat) {
    engineGsplat.splatBudget = Scene.ENGINE_SPLAT_BUDGET;
}
```

取值 1e8 = 本项目最大支持量级（"1 亿高斯"档），即引擎侧不设限。
引擎 `splatBudgetMode` 默认 `GSPLAT_BUDGET_TARGET`（不是硬上限模式）；
`_enforceBudget` 只作用于 octree LOD 实例，本项目当前走自己的 LOD / 导入抽稀，
所以设大不会额外分配显存（`BlockAllocator` 是链表，容量只是数值）。

## 2. 验证（真实 WebGPU / `dist/test-model.ply`，探针 `_tmp/probe-v4-wgsl-errors.cjs`）

| 通路 | splatBudget | 非背景像素 | 编译/校验错误 |
|---|---|---|---|
| webgpu + unified（默认） | 100000000 | 47.4% | 0 / 0 |
| webgpu + 主线（unified=0） | 100000000 | 46.3% | 0 / 0 |
| webgl2 + 主线 | 100000000 | 29.0% | 0 / 0 |

其它检查：`npx tsc --noEmit` exit 0；`npx eslint src/scene/scene.ts` exit 0；`npx rollup -c` exit 0。

## 3. 后续注意

- 若以后接入引擎的 octree LOD（目前没有），需要重新决定这个值（或不设，让引擎按 `TARGET` 模式均衡）；
- 不要再使用组件级 `component.splatBudget`（空实现）；场景级真源是 `scene.gsplat.splatBudget`；
- 2.24.3 的 `lodMode` setter 也是空的、getter 恒返回距离模式（`gsplat-params.js:224-228`），
  升级文档里"选 lodMode"这一条在 2.24.3 上不成立，无需设置。

## 4. 补记（2026-12-15）：接入引擎 octree LOD 后

引擎 octree LOD 已接入 streamed SOG（见 `docs/V4-引擎octree-LOD接入-2026-12-15.md`）。
`ENGINE_SPLAT_BUDGET` 现为 **4,000,000**（不是本文历史值 1e8），以让引擎的 octree 预算均衡
真正生效；引擎 2.24.3 的预算只约束 octree 实例，普通 placement 是 fixed，不会被裁。
运行时覆盖为 `window.__SPLATROOM_ENGINE_SPLAT_BUDGET__`（正数）。本文 §2 的 1e8 验证数据保留为
历史记录；当前默认预算下的画面回归见新文档 §2。
