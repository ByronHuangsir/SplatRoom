# V4 引擎 octree LOD 接入（2026-12-15）

> 结论先说：streamed SOG（`lod-meta.json` + 分块 SOG）导入后，在 **WebGPU + unified** 通路下由引擎
> `GSplatOctreeResource` 负责渲染和流式 LOD；SplatRoom 的 base asset / 编辑数据保持不变。
> 只有**未编辑、无选区、未导出、且运行时 LOD 开关打开**的原始模型才允许引擎接管；
> 其余情况切回 base。WebGL2、`?unified=0` 或显式关闭开关时仍走 V3 的 SplatRoom 代理层。
>
> 对应上一轮的后续项：`docs/V4-LOD复用验收-2026-12-14.md` §4 的"以后接入引擎 octree 再重跑"。
> `splatBudget` 的取值也因此从 `1e8` 改为 `4e6`，见
> `docs/V4-splatBudget显式设置-2026-12-14.md` §4 补记。

## 0. 接入前的状态

- V3/V4 已能把 streamed SOG 导入成可编辑的 `Splat`：splat-transform 物化用户选择的 LOD（默认是
  预算内最细层），`attachLodFromFile` 再把其余粗层重新物化成 SplatRoom 代理层。
- 引擎侧的 `GSplatOctreeResource`（PlayCanvas 2.24.3 已导出）此前没有被使用：`Splat` 只接
  `GSplatResource`，`Splat.bindAsset` / `replaceData` / 状态纹理都假设全局行号。
- 引擎 octree 的分块资源来自 manifest 里的 `file`/`offset`/`count`；与 SplatRoom 的
  `state`（选中/锁定/删除）和每 splat 变换纹理没有行号映射。因此本轮把引擎 octree 定位为
  **原始未编辑模型的渲染替代资产**，而不是编辑数据源。

## 1. 接入结构

### 1.1 新模块 `src/lod/engine-octree.ts`

- `attachEngineOctreeFromFile(scene, fileSystem, filename, splat)`：
  - 只在 `graphicsDevice.isWebGPU`、`__SPLATROOM_UNIFIED__ === true` 时尝试；
  - 从导入用的 `MappedReadFileSystem` 读取 `lod-meta.json`，校验 `tree` / `filenames` / `lodLevels`；
  - 构造 `new GSplatOctreeResource(filename, manifest, customLoader)`，包成 `Asset` 后注册到
    `app.assets`，再 `splat.setEngineOctreeAsset(asset)`。
- `OctreeUnitAssetLoader` 实现引擎需要的 `load / getResource / unload / dequeue / destroy` 契约：
  - 最多同时解码 2 个 unit，其余按优先级排队（与引擎自带 `GSplatAssetLoader` 的
    `maxConcurrentLoads = 2` 一致）；`unload` 会使在途请求失效并释放资源。
  - 按需读取单个 leaf unit（`<lod>_<file>/meta.json` + 贴图），用 splat-transform 的
    `readFile` + `materializeToDataTable` + `dataTableToGSplatData` 直接物化；
  - **不走** `loadGSplatData`：后者会做离群点剔除，可能删行，破坏 manifest 的 offset/count 行号；
  - 每个 unit 建一个 `GSplatResource`，并给它补一条 `splatTransform` 额外流（`R16U`，零填充 =
    identity）。没有这条流时，SplatRoom Patch 9 的 copy-to-workbuffer 着色器会在
    `GsplatWorkBuffer-MRT-0` 报 Invalid RenderPipeline（`splatTransform` undefined）。
  - 分块加载完成后回调 `scene.forceRender = true; scene.requestFrames(4)`，配合按需渲染。

### 1.2 `Splat` / `Scene` / `editor-lod`

- `Splat` 新增两个字段和三个方法（`src/splat/splat.ts`）：
  - `engineOctreeAsset` / `engineOctreeActive`；
  - `setEngineOctreeAsset` / `setEngineOctreeActive` / `releaseEngineOctree`。
  - `setEngineOctreeActive` 只切换 `entity.gsplat.asset`；`splatData`、state/transform 纹理和
    SplatRoom 代理层都保持原样。`replaceData` 与 `remove` 会释放 octree asset。
- `Scene.updateLodSwitching`（`src/scene/scene.ts`）：
  - 每个 splat 只要挂了 `engineOctreeAsset`，就根据 `lod.allowEngineOctree` 切到/切回 base；
  - 引擎 octree 激活时跳过 SplatRoom 代理层换层（避免两套 LOD 同时改显示数据）；
  - 新增 `engineOctreeNeedsFrames()`：激活的 octree 还在流式加载 / `awaitingLodUpdate` 时，
    即使本应用按需渲染也保持出帧。
- `editor-lod.ts` 新增 `lod.allowEngineOctree` 准入门：
  - 先复用 `lod.allowProxy`（要求运行时 LOD 已打开、非导出、非拖动、非选区、非 undo/redo）；
  - 再要求 `!editHistory.canUndo()` —— 只有未编辑过的原始模型可用；
  - `restoreFullResolution()`（编辑前/导出前）会先把 active octree 切回 base，再回全分辨率代理层。
- 全局逃生门：`window.__SPLATROOM_ENGINE_OCTREE__ = false` 同时关闭资产创建和准入，
  直接走 SplatRoom 代理层。`__SPLATROOM_UNIFIED__ = false` / `?unified=0` / WebGL2 也自动回退。

### 1.3 文件导入接线（含一个导入卡死修复）

`src/app/file-handler.ts`：

- `lod-meta.json` 容器导入成功后，先尝试 `attachEngineOctreeFromFile`；成功就不再做
  `attachLodFromFile`（省掉把粗层重新物化成 GSplatData 的时间和内存），失败才回退到 V3 代理层。
- 修复：多文件容器（`meta.json` / `lod-meta.json` / `lcc` / `lcc2`）之前会把主文件 `Blob` 交给
  导入 worker。worker 只收到主文件，无法解析同目录的分块文件，导入会一直卡到 10 分钟看门狗。
  现在容器导入统一传 `null`，走主线程 + 完整 `ReadFileSystem`；单文件（PLY/SPZ/单个 .sog 等）
  的 worker 路径不变。

### 1.4 引擎 `splatBudget`

`Scene.ENGINE_SPLAT_BUDGET` 从 `1e8` 改为 `4_000_000`。引擎 2.24.3 的预算只约束
`_octreeInstances`（普通 placement 是 fixed，不裁），所以这个值只在引擎 octree 存在时生效；
`TARGET` 模式会按预算尽量选细层。运行时覆盖：
`window.__SPLATROOM_ENGINE_SPLAT_BUDGET__ = <正数>`（在 Scene 构造前读）。

## 2. 验证

### 2.1 真实 WebGPU（小型 streamed SOG，2000 / 1000 点，2 个节点）

| 检查 | 结果 |
|---|---|
| base 数据 | 2000 点，`splatData` 仍在 |
| 引擎 octree 资产 | 存在、`active=true`、placement 为 `GSplatOctreeResource` |
| octree 节点 / 文件 | 2 节点 / 2 文件 |
| 默认预算 | `splatBudget = 4,000,000`，`TARGET` |
| 预算 500 | 切到 file 0（LOD1），active splats **1000** |
| LOD 换层复用统计 | `full=3`、`reuseRefused=0`，无 Patch 16 警告 |
| 有选区（state selected） | `allowEngineOctree=false`，切回 base（placement 不再是 octree） |
| 清掉选区 | 恢复 octree |
| 运行时 LOD 关闭 | 切回 base；重新打开恢复 octree |
| 非背景像素 | **48.5%**，无 shader/pipeline/console error |

### 2.2 真实 WebGPU（多 leaf / 多 LOD，1.2M + 600k，32 个引擎节点，12 个 unit 文件）

| 预算 | 已加载 unit | active splats | world version | reuse |
|---|---|---|---|---|
| 4,000,000 | 12 | 1,200,000 | 4 | — |
| 800,000 | 12 | 787,402 | 6 | `full=2`、`reuseRefused=0` |
| 300,000 | 4 | 600,000 | 8 | `full=2`、`reuseRefused=0` |

- 预算 300k 停在 600k 是引擎 `TARGET` 模式在"再往下没有更粗层"时的结果，不是漏切。
- 每次换层 world version 都推进（4→6→8），Patch 16 的 `full` 计数递增；`reuseRefused`
  保持 0（危险分支只在"版本没变、sortNeeded 又没开、只有 LOD 指纹变"时触发），没有旧帧/脏画面。
- 画面非背景像素 **78.2%**；全部已加载 unit 的 `splatTransform` 流都存在；无 console error。

### 2.3 回退路径

- **WebGL2**：`lodfixture` 小模型和 1.2M/600k 大夹具均 `engineOctreeAsset=false`，
  `lodAssets=[600000]`（V3 代理层），画面 **78.2%**，无 error。
- **WebGPU + `__SPLATROOM_ENGINE_OCTREE__ = false`**：同上，`lodAssets=[600000]`，
  `allowEngineOctree=false`，画面 **78.2%**，无 error。

### 2.4 构建 / 回归

- `npm run check`（typecheck + eslint + locales + audit）exit 0。
- `npx rollup -c` exit 0。
- `node docs/verify/verify-engine-octree.cjs "http://localhost:3100/?gpu=webgpu"`（新套件，
  自动生成/清理 `dist/_verify-octree` 夹具）：**14/14 PASS**（包含上面的
  attach / budget / selection / auto-off / pixel / no-error 检查）。
- 针对性回归：
  - `verify-model-renders`（WebGPU）：`failed: 0`，32.1% non-background；
  - `verify-sort-order --gpu=both`：**12/12 PASS**（WebGPU 与 WebGL2 各 6 个角度）；
  - `verify-import-worker`（WebGPU，test-model.ply）：`failed: 0`；
  - `verify-import-budget`（WebGPU，test-model.ply）：`failed: 0`。

## 3. 已知局限与后续

- **只服务不可编辑的原始模型**：引擎 chunk 行号无法和 base 的 state/transform 行号一一对应。
  选择、锁定、删除、变换一旦发生，就切回 base 全分辨率（或 V3 代理层）。要让编辑态也用
  octree，需要在引擎投影器/工作缓冲里携带全局 base row id，并为每个 chunk 建立 state/transform
  子纹理——本轮未做。
- **base 仍然物化**：为了编辑，导入时仍会按 LOD 选择弹窗物化一份 base GSplatData；引擎
  octree 只省掉了"粗层再物化 + 渲染时全量上传/排序"的开销。真正把编辑数据也流式化不在本轮范围。
- **分块解码在主线程**：`OctreeUnitAssetLoader` 当前用主线程 splat-transform 物化 unit；
  超大场景边加载边编辑可能卡顿，后续可挪到 worker。
- **继承引擎预算的边界**：`splatBudget` 是整个场景的 octree 预算；若同场景还有大量固定
  placement，留给 octree 的预算会被扣减。
- **运行时 LOD 开关**：必须让 `lod.allowProxy` 为真引擎 octree 才会接管。B/C 档导入会自动打开，
  A 档（<500 万）需要用户在设置里打开运行时 LOD（或探针 `lod.setAuto`）。
- **`reuseRefused` 验收口径**：引擎 octree 换层也会推进 world version / `sortNeeded`，因此
  真实换层的 `reuseRefused` 仍为 0、`full` 递增；不要把它当成"必须出现 `reuseRefused`"的失败。
  合成探针仍用于验证那条危险分支本身。
