# 上游对比：SuperSplat 3.3.0 渲染通路 vs SplatRoomV3 本地 fork

> ⚠️ **2026-12-14 更正**：本文的对比基线是 SuperSplat 3.3.0 / playcanvas 2.22.1，**已过期**。上游最新为 SuperSplat v3.10.2、playcanvas 2.24.3（2.24.4）；升级目标已改为 2.24.3，补丁锚点体检与取舍见 `docs/上游对齐-SuperSplat3.10.2与playcanvas2.24.3-2026-12-14.md`。


- 日期：2026-11-19
- 范围：**只读源码对比**。未运行任何 build / npm / git 网络操作。
- LOCAL = `SplatRoomV3-0`（playcanvas 2.21.3 + 引擎源码补丁；应用层自有 WebGL2 per-instance 主线与 WebGPU `unified` 通路）
- UPSTREAM = `_tmp/ss330/supersplat-3.3.0`（playcanvas 2.22.1；自持 `projected-splat-renderer.ts` + 自有 WGSL）

## 结论速览（八句话）

1. **通路归属**：上游自持整套 renderer（compute 投影器 + 排序器 + 绘制 + 拾取 + 深度缩减，`projected-splat-renderer.ts:236-1198`），本地是"引擎的 unified 通路 + 13 个源码补丁 + 应用层每帧重装材质"。
2. **排序键**：上游是 **20 位** 线性近/远归一化键、无决胜位、行号走**独立 payload 缓冲**（`projected-splat-projector-shader.ts:493-495`）；本地最终态（Patch 15）是**满 32 位 IEEE754 保序**键、决胜位为 0，行号靠塞进 projCache 第 9 个字（`compute-gsplat-projector.js:160-163, :221`）。
3. **行号 vs 槽位**：本地的根因是"引擎把 sort slot 当行号用"（`unified-shaders.ts:75-87`），靠 Patch 3 偷一个字补上；上游**从来不存在**这个问题——缓存按 entry 索引、槽位只是压缩表的顺序，行号由 `compactEntries` 随排序一起置换（`projector:495`、`renderer:1035-1037`）。
4. **双附件**：双方都有 MRT（RT0 color + RT1 work）。上游自己写片元、自己声明 `fragmentOutputTypes`，天然合法（`projected-splat-shader.ts:305-319`）；本地必须改引擎 `frag/gsplat.js` + hybrid 材质（Patch 8/8a/8b）才能让引擎默认材质在双附件下合法。
5. **调色落点**：双方都放在**投影 compute**（每 splat 一次）。上游有正式的 `ProjectorUniforms.colorRow0..2` + `previewMode` + `colorPalette` 纹理；本地的 compute uniform 布局被引擎写死、自定义 uniform 没有槽位，只能"烘成源码常量"（`unified-shaders.ts:553-561`）。
6. **LOD/预算**：上游**应用层完全不用** octree/LOD（`src/` 里 grep `octree|lod` 零命中除 `motionBudgetMs`），改用**运动期随机透明 + 三重剔除**（尺寸/贡献/遮挡）压帧；本地反而自建了代理层 LOD（`src/lod/*`）+ 三档预算（`core/splat-tier.ts`、`browse-budget.ts`、`motion-quality.ts`）。
7. **拾取**：上游有 **GPU id pass（行号即 cache entry）+ GPU footprint-intersect compute**（`picker.ts:93-188`、`footprint-intersect-shader.ts:33-115`）；本地在 unified 通路走 **CPU O(n) 拾取**（`cpu-pick.ts`，已搬进 worker），GPU 路线是"探到了但默认关闭"的半成品（`unified-material.ts:692-760`）。
8. **可迁移性**：上游有而本地没有的四件事（排序载荷、随机透明、footprint compute、自持材质）；本地有而上游没有的四件事（代理层 LOD、三档设备预算、裁剪盒 soft-edge/cap、粒子特效）。

---

## 1. 通路归属：谁拥有 compute 排序 / projector / render

### 1.1 UPSTREAM：自持，一条渲染器包办

`ProjectedSplatRenderer` 是**应用层**类，直接 `new Compute / Shader / ComputeRadixSort / StorageBuffer`，不经过引擎任何 gsplat 通路：

| 职责 | 位置 | 证据 |
|---|---|---|
| 投影 compute（每 placement 一个 `Compute`） | `projected-splat-renderer.ts:519-529` | `placement.compute = new Compute(this.device, this.getVariant(bands).shader, ...)` |
| 基数排序器 | `projected-splat-renderer.ts:242` | `this.sorter = new ComputeRadixSort(this.device, { indirect: true })` |
| 间接绘制参数 compute | `projected-splat-renderer.ts:530-557` | `ProjectedSplatIndirectArgs` |
| 深度缩减 compute（遮挡剔除用） | `projected-splat-renderer.ts:582-608` | `ProjectedSplatDepthReduce` |
| footprint 相交 compute（框选） | `projected-splat-renderer.ts:648-680` | `FootprintIntersect` |
| 绘制材质 / 网格 / 实体 | `projected-splat-renderer.ts:164-167` | `ShaderMaterial` + 自建 `MeshInstance` + `Entity` |
| 完整一帧的 submit | `projected-splat-renderer.ts:809-1162` | `render(forPick = false)` |

**耦合面**：只有三处对外契约——(a) 从 `Splat` 拿 `EditorSplatResource` 的流纹理；(b) 引擎的 `device.getIndirectDrawSlot / getIndirectDispatchSlot`（`renderer.ts:998-1002`，间接槽位仍是引擎持有）；(c) `scene.movingRender` 等 app 状态（`renderer.ts:876`）。**没有任何一处修改 `node_modules`**。

### 1.2 LOCAL：寄生在引擎 unified 通路上，补丁 + 应用层双层

本地**没有**自己的 renderer；它把引擎的 `GSplatHybridRenderer` 整条接管，靠两层手段：

**第一层：13 个对 `node_modules/playcanvas` 源码树的补丁**（`scripts/apply-patches.js`）。改的引擎文件与用途：

| 补丁 | 目标引擎文件 | 锚点 | 改了什么 |
|---|---|---|---|
| 3a | `scene/shader-lib/wgsl/chunks/gsplat/compute-gsplat-projector.js` | `sortKeys[dst] = sortKey;`（:107） | 在其后注入 `projCache[base + 8u] = projected.splatId;`（:83-121） |
| 3b | `gsplat-projector-constants.js` + `gsplat-unified/constants.js` | `const CACHE_STRIDE = 8;`（:136-143） | 8 → ≥9 |
| 6（默认 0=关） | 同上 projector chunk | sortKey 行（:295-314） | 原地替换键低 N 位为 `splatId & mask` |
| 7a/7b/7c | `gsplat-unified/gsplat-hybrid-renderer.js` + `gsplat-manager.js` | `prepareRenderView(...)` / `sortAndProjectForCamera(...)` / `projector.dispatch({` / manager 调用点（:353-480） | 加 `srSortKey`/`srReuse`：什么都没变时跳过 `projector.dispatch()` 与 `gpuSorter.sortIndirect()` |
| 8a | `scene/shader-lib/wgsl/chunks/gsplat/frag/gsplat.js` | `output.color = vec4f(fragColor.xyz * fragColor.a, fragColor.a);`（:509-517） | 补 `output.color1 = vec4f(0.0);` |
| 8b | `gsplat-hybrid-renderer.js` | `uniqueName: "UnifiedSplatHybridMaterial", ...`（:529-537） | 补 `fragmentOutputTypes: ['vec4','vec4']` |
| 9 | `.../frag/gsplatCopyToWorkbuffer.js` | `@fragment fn fragmentMain(...)` + `#else` 分支（:585-676） | 注入 `transformPalette` 纹理 + `srQuatFromMat3` + `applyPaletteTransform`（局部空间调色板矩阵在 local→world 处生效） |
| 10a | `gsplat-projector-constants.js` | `const CACHE_STRIDE = 9;`（:715-726） | 9 → 12 |
| 10b | projector chunk | `projCache[base + 8u] = projected.splatId;`（:738-751） | 追加槽 9/10/11 = 世界中心 |
| 11 | `gsplat-hybrid-renderer.js` | `const viewportWidth = Math.floor((xrView ? ... : this.device.width) * rect.z);`（:795-808） | 无 `cameraComponent.renderTarget` 时改用 `globalThis.__SPLATROOM_RENDER_SIZE__` |
| 13 | projector chunk + hybrid renderer | sortKey 行 / `roundedNumBits,`（:844-861） | 键左移 8、低 8 位决胜；排序位宽 `roundedNumBits + 8` |
| 14 / 14b | projector chunk / `gsplat-unified/gsplat-projector.js` | — / `new StorageBuffer(this.device, capacity * cacheStride * 4)`（:965-972） | 自检钩子；`projCache` 加 `BUFFERUSAGE_COPY_SRC` |
| 15 | projector chunk + hybrid renderer | 分箱量化 4 行 / `roundedNumBits + 8,`（:1056-1088） | 分箱量化 → IEEE754 保序 u32；排序位宽 → 32 |

> 实测当前 node_modules 的落地状态：`CACHE_STRIDE = 12`（`gsplat-projector-constants.js:3`）；projector 里 `sortKey = srKey`（`compute-gsplat-projector.js:163`），分箱那 4 行只剩"保留变量声明"（`:145-150`）；`projCache[base+8u] = splatId`（`:221`）、`+9..11` = 世界中心（`:224-226`）。

**第二层：应用层每帧重装材质**（`src/splat/unified-material.ts`）：
- 引擎 `GSplatComponent.get material()` 在 unified 下返回 `null`（`unified-material.ts:10-12` 注释引用 `playcanvas.mjs:88810-88825`）；
- 材质是按 layer 建的 `UnifiedSplatHybridMaterial`，且 `GSplatManager.update() → renderer.frameUpdate → copyMaterialSettings` **每帧覆盖它**（`unified-material.ts:13-16`）；
- 于是每帧在 `Scene.onPreRender` 里 `ensureUnifiedMaterialHook()`（`scene.ts:975-987`）→ 找到材质（`unified-material.ts:282-292`）→ 内容变了才写 chunk（`:479-491`）→ 整块替换 `shaderDesc`（`:363-450`）→ 写 ~35 个 uniform（`:539-616`，带 per-material 参数缓存）。

**耦合面（本地）**：比上游大一个数量级。
1. 引擎内部实现细节被固化成契约：`CACHE_STRIDE`、projCache 的 word 语义、`gsplatModifyVS` 这个 chunk 名、`_updateMaterial` 的取法、`copyMaterialSettings` 每次覆盖、`markSorted` 的 `!sortedBefore` 首传条件（`unified-material.ts:626-655`）、`world.invalidate({workBuffer:true})`。
2. 每帧都要跑一遍"确保装好"（`scene.ts:1000-1134`），任何一次引擎重建都留下一个失效窗口（`:369-381` 明确记录：第一帧仍是单输出片元 → 管线无效警告）。
3. 升级 playcanvas 时补丁锚点会失配（`unified-shaders.ts:13-15` 已经写了"升级时必须重新核对这一份"）。

**一句话**：上游是"我拥有全部管线"，本地是"我把引擎的管线改造成我的"。前者的耦合面是引擎的**公开 API**，后者的耦合面是引擎的**私有实现 + 私有常量 + 私有材质生命周期**。

---

## 2. 排序与深度键

### 2.1 LOCAL 的演化线（四代键）

引擎基线（playcanvas 2.21.3，未打补丁前）：

- 排序位宽：`const numBits = Math.max(10, Math.min(20, Math.round(Math.log2(elementCount / 4))));`
  `const roundedNumBits = Math.ceil(numBits / radixBits) * radixBits;`
  （`gsplat-hybrid-renderer.js:262-264`）⇒ 有效位宽 ∈ {12, 16, 20}（radix 4）或 {16, 24}（radix 8）。
- 分箱：固定 **32 个 bin**，按"距相机 bin 的距离"分权重 40 / 20 / 8 / 3 / 1（`gsplat-sort-bin-weights.js:2-18`）；每个 bin 的 `divider = floor(weight/total * bucketCount)`，`base` 是前缀和（同文件 `:47-76`）。
- 键：`u32(binWeights[bin].base + binWeights[bin].divider * binFrac)`，`binFrac` 来自
  `let d = dist * uniforms.invRange * f32(uniforms.numBins); let binFloat = clamp(d, 0.0, f32(uniforms.numBins) - 0.001);`
  （`compute-gsplat-projector.js:147-150`）
- `dist` = `dot(center - cameraPosition, cameraDirection) - minDist`（`:142-143`；`RADIAL_SORT` 时是径向距离 `:137-140`）。

| 代 | 深度位 | 并列决胜位 | 排序位宽 | 状态 | 证据 |
|---|---|---|---|---|---|
| 基线 | `roundedNumBits`（≤24），32 bin × 各自 divider 级 | 0 | `roundedNumBits` | 被覆盖 | `gsplat-hybrid-renderer.js:262-264`；`gsplat-sort-bin-weights.js:2-3,47-76`；`compute-gsplat-projector.js:147-150` |
| Patch 6 | `roundedNumBits − N`（键低 N 位被**原地替换**） | N（`splatId` 低 N 位） | `roundedNumBits` | **默认关**（`SPLATROOM_TIE_BITS=0`） | `apply-patches.js:270-321`（`:284-288` 记录"远场分辨率砍成 1/2^N ⇒ 特定角度碎掉"） |
| Patch 13 | `roundedNumBits`（整体**左移 8**，零损失） | 8（`splatId & 255`） | `roundedNumBits + 8` | 默认开，**已被 15 覆盖** | `apply-patches.js:818-869`；node_modules 现有 `roundedNumBits + 8` 已被 15 改成 `32` |
| **Patch 15（当前）** | **32 位全宽**（IEEE754 单调映射：`bitcast<u32>(max(dist,0))`，符号位翻转） | **0** | **32** | 默认开（`SPLATROOM_SORT_KEY=monotonic`） | `compute-gsplat-projector.js:154-163`；`apply-patches.js:979-1093` |

Patch 15 的动机（`apply-patches.js:986-994`）：旧键的 `clamp(d, 0, numBins-0.001)` 上界在"顶视共面高斯"时把不同深度压成同一个 `binFrac=0.999` ⇒ **键本身丢掉深度信息**，GPU 基数排序是稳定排序 ⇒ 远层压住近层。实测两层 depth 双双饱和在 bin 31。

### 2.2 UPSTREAM 的键

```wgsl
let normDepth = saturate((depth - uniforms.near) / (uniforms.far - uniforms.near));
sortKeys[slot] = u32((1.0 - normDepth) * f32((1u << 20u) - 1u));
```
（`shaders/projected-splat-projector-shader.ts:493-494`）

- `depth = -viewCenter.z`（同文件 `:243`），是**视空间深度**，不是点积前向深度。
- 归一化用**相机裁剪面** `uniforms.near / far`（`:119-121` 明确注释 "camera clip planes, used to linearly normalize view depth for the sort key"），不是场景 AABB 估的 `minDist/maxDist`。
- 位宽 **20 位**：`const SORT_KEY_BITS = 20;`（`projected-splat-renderer.ts:65`，注释 "sortKeys stores (~depth) >> 12, so the top 12 bits are always zero and sorting more than this cannot change the ordering"）。
- 实际排序位宽：`const sortBits = roundUp(SORT_KEY_BITS, this.sorter.radixBits);`（`renderer.ts:1031`）⇒ 20（radix 4）/ 24（radix 8）。注释 `:1024-1030` 说明为什么必须向上取整（非 4/8 整数倍会让 OneSweep 的 lookback 死循环 ⇒ D3D12 TDR）。
- **没有决胜位**。

### 2.3 双方键位数分配表

| | 深度 | 决胜 | 行号载体 | 总位宽 |
|---|---|---|---|---|
| LOCAL 基线 | `roundedNumBits`（≤24，32 bin 分段） | 0 | 无（读不到行号 ⇒ Patch 3 之前就是"随机状态"） | `roundedNumBits` |
| LOCAL Patch 13 | `roundedNumBits` | 8 | 8 位挤在键尾 | `roundedNumBits + 8` |
| **LOCAL Patch 15** | **32**（浮点保序） | **0** | projCache word 8（12 word/槽） | **32** |
| **UPSTREAM** | **20**（线性 near..far） | **0** | `compactEntries`（独立 u32/槽） | **20–24** |

### 2.4 精度/并列问题的双方对比

- **本地的问题已经被 Patch 15 大幅缓解**：键不再 clamp 上界、不再依赖 `invRange`，不同 float 深度 ⇒ 不同键。但残留两点：
  1. **真并列无决胜**。Patch 15 注释（`:1005`）认为"真并列就是并列，数学上本就无先后"。这在**稳定排序 + 每帧 atomicAdd 重分配槽位**的前提下不成立：槽位序每帧变 ⇒ 并列项的绘制顺序每帧变。Patch 13 的决胜位本来是治这个的，但 Patch 15 把它撤了。⇒ **本地当前仍存在"深度真值相等时逐帧摆动"**，只是触发面比原来窄（需要 `dist` 逐位相等，即顶视看严格共面平面）。
  2. 键的方向来自 `dist`（点积前向深度 − `minDist`），`minDist` 由 AABB 估；Patch 15 用 `max(dist, 0)` 把负值截到 0 ⇒ 相机"在 AABB 内"时所有负深度高斯会**并列在 0**。这是上一代 clamp 的同类问题换了个位置。**未核实**这个截断在真实场景里的发生率。

- **上游的问题**：`saturate(...)` 同样有上/下界饱和。当某个高斯超出 `near..far` 时会被压成键 0 或 2^20−1 ⇒ 与边界上的其它高斯并列。但：
  - near/far 是相机裁剪面，正常场景下高斯几乎不会越界（越界的本来就被投影器剔掉：`projector:244` 有 `if (uniforms.isOrtho == 0u && depth <= 0.0) return;`）；
  - 更深一层，上游**不靠键解决并列**：排序带 payload（见 §3），稳定排序下的并列顺序 = `compactEntries` 的输入序 = projector 的 append 序 = `atomicAdd` 序 —— 看上去和本地一样不稳定。**但上游在"什么都不变"时不排序**（见 §2.5），所以并列只在真正有变化的那一帧抖动一次。

### 2.5 本地的应用层排序门控 vs 上游的"运动期不排序"

**本地**（`src/splat/splat.ts`）：
- `const SORT_MOVE_DEG = 0.75;`（`:101`）—— 相机转过这么多度才允许派发一次排序。
- `ensureSorterGate(sorter)`（`:1453-1476`）：直接**替换** `sorter.setCamera`，走 `_sortAdmit(now, pos, dir)` 准入 → `postSort(pos, dir)`（`forceUpdate: true`）；被挡下则武装 `_sortSettleAt = now + SORT_SETTLE_MS`。
- `onPreRender()`（`:1907-2100`）：先用 `pos / forward / **up**` 三向量做 `1e-12` 灵敏检测（`:2004-2018`，`:1991-1997` 记录了"±Y 极点上 azim 自转只有 roll 变"这个坑），再走准入/停手补帧。
- 预测位姿：`_sampleSortMotion` / `_sampleSortConsume`（`:2030-2032`）+ `postSort` 里做顺序延迟补偿。

> ⚠️ **关键发现（对症状 C 最重要的一条）**：这一整套闸门**只在 per-instance 主线生效**。`onPreRender` 开头就是
> ```ts
> if (!this.entity?.gsplat?.instance) { ...warn...; return; }
> ```
> （`splat.ts:1919-1925`），而 unified 通路下 `instance` 恒为 `null`（`splat.ts:410-418`、`rebuildMaterial` 直接 return）。**⇒ WebGPU/unified 通路上没有任何应用层排序限流**，唯一的限流是引擎侧 Patch 7 的"什么都没变就复用"。相机一转，每帧都完整重投影 + 重排序。

**上游**（`projected-splat-renderer.ts` + `scene.ts`）：
- 运动帧根本**不排序**，改走 1 spp 随机透明：`this.setStochastic(this.scene.movingRender && !forPick);`（`renderer.ts:874-876`）。
- `setStochastic` 切换材质变体：`STOCHASTIC` define + `blendType = BLEND_NONE` + `depthWrite = true`（`renderer.ts:405-414`）。
- 片元里按 `hashU32(quad, gaussianId)` 的概率阈值丢弃/保留，写 `alpha = 2.0` 当哨兵（`projected-splat-shader.ts:275-303`），由最终 blit 做 2×2 四分层解析（`blit-shader.ts:26-95`）。
- 静止后回到排序路径，出干净帧（`scene.ts:105-136` 的 `autoEngageMs = 60` 决策；`scene.ts:537-553`）。

⇒ 上游用"**换一种不需要顺序的渲染方式**"绕开了整个排序误差问题；本地用"**把排序键和重排时机修到尽量对**"来逼近。前者对"大模型卡顿"的收益是 O(1) 的（不再排序），后者是 O(1) 的边缘优化（少排几次）。

---

## 3. 行号 vs 排序槽位

### 3.1 本地：引擎把 sort slot 当行号用（根因已在注释里写成血泪史）

引擎机制（`unified-shaders.ts:75-87` 逐条引用）：
- 投影器每帧用 `localDst = atomicAdd(&wgCount, 1u)` **重新分配写槽**，再按槽位落 `sortKeys[dst]` 与 `projCache[dst * CACHE_STRIDE]`；
- `gpuSorter.sortIndirect(projector.sortKeys, ...)` **只排键、不带 id**；
- 顶点着色器拿到的是 `let cacheIdx = sortedIndices[order];`（`unified-shaders.ts:209`）—— 这是**槽位**，不是行号。

后果与修法（同样是注释里的一手实测）：
> 拿槽位查按行号索引的状态贴图 ⇒ 每帧给每个高斯贴一个**随机**状态。实测症状（4M 真实扫描件、相机静止、框选左半边）：新增的高亮黄像素铺满全屏、质心 x=0.59、只有 27.5% 落在选区内；逐帧像素翻转 50%。（`unified-shaders.ts:80-84`）

修法 = **Patch 3**：让投影器把 `projected.splatId` 写进缓存备用字 word 8（`apply-patches.js:83-124`），`CACHE_STRIDE` 8 → 9（`:136-147`）；顶点侧 `let srRow: u32 = projCache[base + 8u];`（`unified-shaders.ts:255`）。

**代价链条**：`CACHE_STRIDE` 从 8 → 9（行号，Patch 3）→ 12（+3 个 f32 世界中心给裁剪盒，Patch 10）。projCache 显存 +50%（`apply-patches.js:81` 记 "+12.5%（20M 约 +80MB）"，Patch 10 再加 3/9 ≈ +33%）。

`projCache` 当前的 word 语义（`CACHE_STRIDE = 12`，实测自 `compute-gsplat-projector.js:195-226`）：

| 槽 | 透视分支 | 正交分支 | 来源 |
|---|---|---|---|
| 0 | ndc0.x (bitcast f32) | clipPos.x | 引擎 |
| 1 | ndc0.y | clipPos.y | 引擎 |
| 2 | ndc1.x | clipPos.z | 引擎 |
| 3 | ndc1.y | clipPos.w | 引擎 |
| 4 | clipPos.w | v1 (2×f16) | 引擎 |
| 5 | v1 (2×f16) | v2 (2×f16) | 引擎 |
| 6 | v2 (2×f16) | pcId / rgb.xy | 引擎 |
| 7 | rgba (4×u8) | (0,alpha) / (rgb.z,alpha) | 引擎 |
| **8** | **源行号 `projected.splatId`** | 同 | **Patch 3** |
| **9-11** | **世界中心 (f32×3)** | 同 | **Patch 10** |

### 3.2 上游：行号从来不是问题

三层保障，**没有一处需要"偷一个字"**：

1. **缓存按 entry 索引，不按槽位**。`let cacheUv = cacheCoord(entry);`（`projector:466`），`entry = uniforms.entryBase + localIndex`（`projector:217`）。entry 是 placement 内的**稳定序号**。
2. **压缩表 + 独立 payload**：
   ```wgsl
   let slot = atomicAdd(&splatCounter[0], 1u);
   sortKeys[slot] = u32((1.0 - normDepth) * f32((1u << 20u) - 1u));
   compactEntries[slot] = entry;
   ```
   （`projector:486-495`）
   注释把设计意图写得很清楚：
   > sortKeys and compactEntries are indexed by compact slot, not by entry; the cache stays indexed by entry, and the entry index rides along as the sort payload so gaussian ids keep their meaning downstream (picking, rings, stochastic dither).（`projector:151-154`）
3. **排序时置换 payload**：
   ```ts
   const sortedIndices = this.sorter.sortIndirect(
       this.sortKeys, this.capacity, sortBits, sortSlotBase,
       this.splatCounter, this.compactEntries, true, true);
   this.material.setParameter('sortedIndices', sortedIndices);
   ```
   （`renderer.ts:1035-1038`）⇒ 顶点侧 `let entry = sortedIndices[order];`（`projected-splat-shader.ts:68`）拿到的是**cache entry 索引**，直接当行号用：`gaussianId`（`:48`）、拾取 id（`:235-236`）、ring 归属判断（`:256`）、stochastic 抖动种子（`:291`）。
4. **压缩/尾部两表共存也不破坏语义**：被剔除的高斯进 `compactEntries` 的**尾部倒向增长区**（`projector:479-483`、`compactTailSlot`），只有中心点覆盖层读它（`projector:155-158`）。

⇒ 上游**逐高斯 id 的稳定性**是架构级属性；本地是补丁级属性。这直接决定了 §7 的拾取方案差异。

---

## 4. 多渲染目标 / 双附件

### 4.1 双方都有 MRT，且语义相同

UPSTREAM（`src/camera.ts:525-560`）：
```ts
const colorBuffer = createTexture('cameraColor', width, height, PIXELFORMAT_RGBA16F);
const workBuffer  = createTexture('workColor',  width, height, PIXELFORMAT_RGBA8);
const depthBuffer = createTexture('cameraDepth', width, height, PIXELFORMAT_DEPTH);
this.splatTarget = new RenderTarget({
    colorBuffers: [colorBuffer, workBuffer],   // RT0: main color (shared), RT1: overlay output
    depthBuffer, autoResolve: false
});
```
LOCAL 的等价物是 `camera.ts` 的 `splatTarget`（RT0 `colorBuffer` + RT1 `workBuffer`），被 `unified-material.ts:495-497, 1119-1129` 反复引用。

### 4.2 差别在"谁声明管线"

**UPSTREAM**：片元是**自己的**，四个分支全部显式写两个输出：

| 分支 | RT0 | RT1 | 行号 |
|---|---|---|---|
| OVERDRAW | `vec4f(1,0,0,0)` | `vec4f(0)` | `projected-splat-shader.ts:244-245` |
| STOCHASTIC | `vec4f(color, 2.0)` | `vec4f(0)` | `:302-303` |
| 轮廓选区开 | `vec4f(color*alpha, alpha)` | `vec4f(0,0,0, select(0, norm, selected))` | `:305-307` |
| 选中且衬底开（80/20 拆分） | `vec4f(color*alpha*0.8, alpha)` | `vec4f(color*alpha*0.2, alpha)` | `:308-315` |
| 其它 | `vec4f(color*alpha, alpha)` | `vec4f(0)` | `:316-318` |

材质是 `new ShaderMaterial(...)`（`renderer.ts:164`），`fragmentOutputTypes` 由自己控制。

**LOCAL**：默认材质是引擎的 `UnifiedSplatHybridMaterial`（`shaderDesc = { uniqueName: "UnifiedSplatHybridMaterial", vertexWGSL: '#include "gsplatHybridVS"', fragmentWGSL: '#include "gsplatPS"' }`，见 `apply-patches.js:529`）。引擎那份片元的 forward 分支只写 `output.color` ⇒ 双附件下管线校验失败：

> `Color target has no corresponding fragment stage output ... targets[1]` → Invalid RenderPipeline → Invalid CommandBuffer（`apply-patches.js:487-489`）
> 后果不是报错而是"画面冻死"：`createRenderPipeline` 不抛异常、只返回无效管线（`unified-material.ts:496-497`）

因此需要 **Patch 8** 两步（`:493-495` 解释为什么缺一不可）：
- 8a：`frag/gsplat.js` forward 分支补 `output.color1 = vec4f(0.0);`（`apply-patches.js:509-516`）
  —— 因为 `FragmentOutput` 结构是 `webgpu-shader-processor-wgsl.js` **扫描 `output.colorN =` 赋值生成的**；
- 8b：hybrid `_material` 补 `fragmentOutputTypes: ['vec4','vec4']`（`:529-537`）
  —— 因为 `pcOutType_i` 别名来自这个字段。

再加上应用层"自写片元"这条路：`installUnifiedShaderOnMaterial` 整块替换 `shaderDesc`（`unified-material.ts:385-448`），`uniqueName` 必须随源码内容变化（用 `hashSource()`，`:502-504`，因为"只用长度当键会让等长改动命中旧着色器"），且**每帧确认**（`copyMaterialSettings` 会覆盖）。

**风险面差异**：上游的 MRT 声明是编译期常量；本地的 MRT 声明依赖"改动一个**共享片元 chunk** + 一个字段注入 + 每帧重装"，并且存在一个已知的一帧窗口——
> `material:created` 监听器里立刻换会更糟：那一刻已在 pass 编码中，`material.update()` 会提前结束命令编码器 ⇒ "RenderPassEncoder ... already finished"（实测 3 → 9 条错误）。已回退。（`unified-material.ts:376-378`）

⇒ Patch 8 只是把"警告"消掉；**真正的合法性仍由每帧重装维持**，这是本地比上游脆弱的核心一处。

---

## 5. 调色 / 色彩管理落点

### 5.1 双方都在投影 compute（每 splat），但可达性完全不同

**共同的理由**：unified/projected 通路的颜色在投影阶段就烘进了缓存，片元只解包，所以 per-splat 调色只能放在 compute 里。

LOCAL 的取证（`unified-shaders.ts:504-527`）：
> unified 通路的颜色是**在投影 compute 里烘进 projCache 的**，而那个 compute 的用户 chunk 来自**绘制材质**的同名 chunk —— 引擎在 `GSplatHybridRenderer` 的 projector dispatch 里调 `_updateMaterial(material)`，`_updateMaterial` 取 `wgslChunks?.get('gsplatModifyVS')` 塞进投影 compute，并在里面 `modifySplatColor(center, &clr)`。
> ⇒ 想改 unified 通路的颜色，**必须覆盖 `gsplatModifyVS`**；覆盖 `gsplatModifyPS` 对这条通路没有任何效果。

**但本地遇到一个硬墙**：
> 投影 compute 的 uniform 布局是引擎写死的二十个字段，自定义 uniform（saturation / contrast / uProbeGain）**没有槽位** ⇒ 永远读到 0。（`unified-shaders.ts:553-556`）

于是本地只能"烘成源码常量"来验证调色是否生效：
```wgsl
const SR_BAKE: bool = __SR_BAKE_ENABLED__;
const SR_BAKE_SATURATION: f32 = __SR_BAKE_SATURATION__;
const SR_BAKE_RED: f32 = __SR_BAKE_RED__;
```
（`unified-shaders.ts:559-561`，模板占位由 `bakeUnifiedModifyVS()` 替换，`:611-633`，带记忆化 `:605-609`）

实际生效的 `modifySplatColor`（`unified-shaders.ts:573-585`）：
```wgsl
var c: vec3f = ((*color).xyz - vec3f(0.5)) / SR_SH_C0;   // SH_C0 = 0.28209479177387814
c = srApplyContrast(c);
c = srApplySaturation(c);
c = c * SR_SH_C0 + vec3f(0.5);
*color = vec4f(c * uniform.uProbeGain, (*color).w);
```
—— 注意它还**读**了 `uniform.saturation` / `uniform.contrast`（`:565, :570`），而按上面的注释这两个 uniform 在 compute 里没有槽位。⇒ **要么注释已过期、要么这条链读到 0（=中性）**。**未核实**（需要真机探针；`SR_BAKE` 那条路的存在本身就说明作者当时认为读不到）。这是本地调色链上一处**语义不明区**。

本地真正完整的调色链在**片元**侧：`srApplyHighlights / srApplyShadows / srApplyContrast / 逐通道 HSL 8 色区`（`unified-shaders.ts:790-830`），以及顶点侧的曲线/饱和度（`:468` 附近）。uniform 名与 per-instance 完全同名（`unified-material.ts:546-549` 走 `applySplatColorParamsCached`）。

**UPSTREAM**：投影 compute 有自己的 `ProjectorUniforms` 结构，调色是**正式字段**：
```wgsl
// rows of the affine colour grade, see color-grade-chunk
colorRow0: vec4f,
colorRow1: vec4f,
colorRow2: vec4f,
lockedColor: vec4f,
previewMode: u32,     // 0 = off, 1 = selected instances, 2 = every instance
```
（`projected-splat-projector-shader.ts:104-114`）

调色本身抽成 chunk `applyColorGradeWGSL` / `paletteGradeWGSL`（`shaders/color-grade-chunk.ts:16-53`）：
```wgsl
fn applyColorGrade(color: vec3f, row0: vec4f, row1: vec4f, row2: vec4f) -> vec3f {
    return vec3f(dot(row0.xyz, color), dot(row1.xyz, color), dot(row2.xyz, color))
        + vec3f(row0.w, row1.w, row2.w);
}
```
—— 用**仿射 3×3 + 偏移**而不是逐通道缩放，注释给出了两个理由（`color-grade-chunk.ts:1-15`）：
1. 饱和度会混通道，而"线性变换 + 偏移"是**复合封闭**的唯一形式（一个调色叠在另一个上仍是一个调色）——逐高斯颜色必需；
2. GPU 侧（chunk）与 CPU 侧（`ColorGrade.apply`）**逐位一致**，视口 / 数据面板 / 导出三者才对得上。

调色条目放纹理：`COLOR_PALETTE_ENTRIES_PER_ROW = 512`，每 entry **4 个 texel**（row0/row1/row2/alpha），entry 0 = 恒等（`color-grade-chunk.ts:22-53`）；GPU 上由 `paletteGrade(index)` 取样（`projector` 里绑定 `@binding(13) colorPalette: texture_2d<f32>`，`:173`）。

**结论**：双方落点相同（投影 compute），但上游是"**加了几个正式 uniform 字段 + 一张 palette 纹理**"，本地是"**在引擎写死的 20 字段布局外面想办法**"。本地这条链的可维护性明显更差：任何一次 `saturation/contrast` 想在 compute 里生效，都得再打一个引擎补丁去扩 `ProjectorUniforms`。

---

## 6. LOD / 预算 / 大模型

### 6.1 UPSTREAM 应用层：不用 LOD，用"画得更少 + 不算顺序"

对 UPSTREAM `src/` 全量 grep `octree|Octree|LodTable|lodMode|budget|Budget`，**只有两处命中且都与 LOD 无关**：
- `projected-splat-renderer.ts:205-209`（`motionBudgetMs = 12`）
- `ui/perf-overlay.ts:19`（60/30 Hz 帧预算注释）

⇒ **SuperSplat 3.3.0 没有使用八叉树 / LOD 表 / 预算平衡器**。这些能力存在于它带的 playcanvas **2.22.1** 里（`node_modules/playcanvas/build/playcanvas/src/scene/gsplat-unified/`）：

| 2.22.1 有 | 2.21.3（本地）有吗 |
|---|---|
| `gsplat-lod-table.js` (5707 B) | **没有这个文件** |
| `gsplat-budget-balancer.js` (5047 B) | 有，但只有 2625 B（旧版） |
| `gsplat-octree.js` (7329 B) / `gsplat-octree-instance.js` (17804 B) | 有，5326 B / 19086 B（签名不同） |
| `gsplat-interval-compaction.js` (12801 B) | 有，同尺寸 |

（以上为两端 `node_modules/playcanvas/package.json` 版本 2.22.1 vs 2.21.3 与目录实测）

`gsplat-lod-table.js` 的思路（`:34-70`）：按 octree 节点 × LOD 层算"升级成本" `upgradeCost / upgradeRatio`，两种模式 `GSPLAT_LODMODE_DISTANCE | GSPLAT_LODMODE_ERROR`，距离模式用 `DISTANCE_BAND_MULTIPLIER = 3` 加权（`:2, :35`）。这是**引擎侧的流式 LOD**，只有 `GSplatContainer`（`EditorSplatResource extends GSplatContainer`，`editor-splat-resource.ts:44`）走 octree 才会用上；而 Supersplat 把它当扁平容器用。

**上游真正的性能手段**（都在 projector compute + 渲染器里）：

| 手段 | 位置 | 效果（源码注释里的实测） |
|---|---|---|
| **尺寸剔除** `2√(2λ₁) < minPixelSize` | `projector:312-315` | 基础 |
| **贡献剔除**（alpha × 面积，像素域）| `projector:413` 附近 + `renderer.ts:968` `minContribution = stochastic ? motionContribution : 0` | 运动期自适应 0 → 上限 1；「A ceiling of 8 culled 88% of the Bowes aerial survivors and doubled the error against the sorted frame; 1 costs ~2 RMS for -26% gpu」（`renderer.ts:67-76`） |
| **遮挡剔除**（上一随机帧的逐块最大深度图）| `projector:348-398` + `depth-reduce-shader.ts` | 「4 px blocks culled 26% of survivors, 8 px 41%」（`renderer.ts:79-84`） |
| **运动期随机透明（不排序）** | `renderer.ts:874-876` + `projected-splat-shader.ts:275-303` | 省掉整趟基数排序 |
| **运动预算调速** | `renderer.ts:562-580`（`motionBudgetMs = 12`，`MOTION_STEP_MS = 50`） | 每 50 ms 最多步进一次，避免 hunt |

⇒ 上游的"大模型不卡"是**每帧按像素代价剔除 + 换一种不需要顺序的着色方式**，**一个点都不改数据**。

### 6.2 LOCAL：自建代理层 LOD + 三档预算

本地反而在这块走得比上游远：

| 模块 | 关键内容 | 证据 |
|---|---|---|
| `src/lod/lod.ts` (15462 B) | **纯 stride 抽样**建代理层（M3-4 起不再用 decimation，因为合并型抽样**拿不到行映射**，而代理层的 `state` 列必须按行映射搬）；`proxyColumns()` 只保留渲染必需列（逃生门 `__SPLATROOM_LOD_FULL_COLUMNS__`）；`suggestLodLevel` 用 `LOD_NEAR_RATIO = 6.5` / `LOD_FAR_RATIO = 18` 距离比；`proxyRowToSourceRow(i) = floor(i * srcCount / proxyCount)` | `lod.ts:2-11, 44-57, 136-150, 162-201, 318-328` |
| `src/lod/editor-lod.ts` (12668 B) | `LOD_GENERATE_MIN = 900_000`；`lod.allowProxy` 闸门（有选区 / 在拖 / 在撤销 / 文档被编辑过 ⇒ 不许用代理层）；`lod.pin/unpin` 防止导出中途切代理层导致**静默数据丢失**；`lod.restoreFullResolution` | `editor-lod.ts:25, 57-140, 107-112` |
| `src/lod/lod-file.ts` (3201 B) | 文件原生多 LOD（`.lod` / 流式 `.sog` / `.lcc2`）的粗层直接当代理注册 | `lod-file.ts:2-23, 49-68` |
| `src/core/splat-tier.ts` (13641 B) | A(<5M) / B(5M~50M) / C(>50M) 三档 × 高/中/低设备三档 ⇒ 导入预算 + 运行时策略 | `splat-tier.ts:1-34` |
| `src/core/browse-budget.ts` (6349 B) | 浏览态帧预算控制器，只输出一个 `coarseness` 档位；`BROWSE_TARGET_MS = 16.7`、`STEP_MS = 600`、`OVER_RATIO 1.08 / UNDER_RATIO 0.75` | `browse-budget.ts:1-40` |
| `src/core/motion-quality.ts` (20740 B) | 交互期降质阶梯（`renderScale` / `minPixelSize` / `minContribution`），**明确注明借鉴上游 3.3.0** 的 `autoEngageMs = 60` 与 `motionBudgetMs = 12` | `motion-quality.ts:1-45` |

`browse-budget.ts:1-19` 的实测表很关键（20M 填充夹具 / RTX 3070 Ti）：

| 点数 | rAF p50 | GPU p50 | lit% |
|---|---|---|---|
| 20M | 44.5 ms | 44.5 | 55.73 |
| 7M（代理层） | 18.0 ms | 15.8 | 55.62 |
| 2M（代理层） | 17.9 ms | 4.6 | 55.69 |

作者结论：**点数才是杠杆**，`minContribution` 那档是"丢 lit 换时间"。这跟上游的判断**恰好相反** —— 上游的贡献剔除被量化成"−26% gpu / +2 RMS"。

### 6.3 一句话定性

- 上游：**流式数据 + 逐帧剔除 + 运动期不排序**，应用层零数据改动，引擎侧有 octree/LOD 能力但没用。
- 本地：**代理层 + 原地摊平**（`proxyColumns` 丢掉全部 `f_rest` 列，`applyLod` 换整份 asset），数据层改动大、行号语义会变（所以 `editor-lod.ts:57-140` 要写一大堆闸门：有选区/有历史就不许用代理层，否则"按代理层行号删全分辨率的点"）。
- 结论：本地确实在用"**代理层 + 原地摊平**"这套上游已经放弃、改用流式/八叉树的方案，但**用闸门把风险围起来了**（`lod.allowProxy` 的三重条件 + `lod.pin`）。代价是 LOD 在"真正需要它的编辑态"里**不能用**，只在"导入后还没动过的浏览态"生效（`editor-lod.ts:67` 原文）。

---

## 7. 拾取与选择

### 7.1 UPSTREAM：三套机制，按"要不要深度"分流

分流逻辑写在一处（`editor.ts:419-428`）：
```ts
const selectionMethod = () => {
    if (events.invoke('selection.useDepth')) return 'pick';                    // 逐像素 id pass
    return (events.invoke('selection.footprint') as number) > 0 ? 'footprint'  // GPU 椭圆相交 compute
                                                               : 'centers';    // 中心点
};
```

**(a) GPU id pass（`picker.ts:93-188`）**
```ts
this.scene.projectedSplatRenderer.renderSortedForPick();   // 保证 sortedIndices 是最新相机
const pickOpIndex = ['add','remove','set'].indexOf(pickOp);
this.device.scope.resolve('pickOp').setValue(pickOpIndex);
this.device.scope.resolve('pickMode').setValue(0);
this.renderPass.blendState = BlendState.NOBLEND;
this.renderPass.init(this.idRenderTarget);                 // = workTarget, RGBA8
this.renderPass.setClearColor(idClearColor);               // (1,1,1,1) = 背景
this.renderPass.update(this.scene.camera.camera, this.scene.app.scene, [splatLayer], emptyMap, false);
this.renderPass.render();
```
片元写 id（`projected-splat-shader.ts:235-236`）：
```wgsl
let id = gaussianId;
output.color = vec4f(vec4u(id, id >> 8u, id >> 16u, id >> 24u) & vec4u(255u)) / 255.0;
```
`gaussianId` = `sortedIndices[order]` 透传的 **cache entry 索引**（`projected-splat-shader.ts:48, 68`）⇒ 天然就是"稳定行号"，不需要任何额外通道。
读回是 `colorBuffer.read(px, py, pw, ph, { renderTarget: rt, immediate: true })`（`picker.ts:166-169`），注释说明为什么必须 `immediate`：
> the id pass is rendered synchronously by prepareId and nothing submits the shared command encoder before the caller awaits us, so a deferred read maps the staging buffer before the copy has run and returns zeros.（`picker.ts:162-165`）

**(b) GPU 深度 pass（`picker.ts:191-249`）**：加法混合 `RGB(ONE, ONE_MINUS_SRC_ALPHA)` + `A(ZERO, ONE_MINUS_SRC_ALPHA)`（`:79-83`），片元写 `vec4f(depth*opacity, 0, 0, opacity)`（`projected-splat-shader.ts:228-233`），解码 `r/alpha`（`picker.ts:306-320`）。分散采样点按 64 px tile 合批读回（`readDepths`，`:254-304`）。

**(c) GPU footprint 相交 compute（`footprint-intersect-shader.ts`）—— 这是本地完全没有的**
- 输入：手势区域表示为**逐行的 x 区间游程**（`intervals` 缓冲：`(rowCount+1)` 个偏移 + `(x0,x1)` 对，`footprint-intersect-shader.ts:8-11`）。
- 每线程一个投影存活项，从 `cacheA/cacheB` 精确重建屏幕椭圆（与渲染/拾取 shader **同一套解码**，`:51-68`），把椭圆化成圆锥二次型 `q11 dx² + 2q12 dxdy + q22 dy² ≤ 1`（`:70-81`），逐行解 x 区间（`:87-97`），与区域的游程求交（`:100-113`），命中就 `atomicOr` 一个字（`:109`）。
- 输出 1 bit/高斯 ⇒ 「byte mask consumed by SelectOp」（`renderer.ts:684-686`），**不读像素、不读回图像**（`:735-737`）。
- 语义：「Exact to mask resolution - no depth test, so it selects through all layers, and reading the compact list means it covers exactly the splats the frame projected (including zero-alpha ones, which stay projected).」（`footprint-intersect-shader.ts:4-7`）

### 7.2 LOCAL：unified 通路走 CPU O(n)，GPU 路线是半成品

`cpu-pick.ts` 文件头把"为什么必须自己写"写成了量出来的结论（`:4-10`）：
> · 这条通路上引擎的拾取那一遍用的是**它自己的拾取材质**（绘制瞬间读到的材质 `matIsOurs = false`），我们的片元不参与 ⇒ 我们怎么写 id 都没用；
> · 它写的是 `vPickId`，来自 work buffer 的 `pcId` 流，而资源格式里根本没有这条流（`GSplatResource` 的流列表是写死的：splatColor / transformA / transformB / splatSH_*），引擎自带的 id 又是 `placementId`（按元素、不是按高斯）⇒ `vPickId` 恒为 0。

实现形态（`cpu-pick.ts`）：
- `cpuPickRect`（`:88-309`）：一趟 O(n)，每像素只留**最前**（按 `clip.w`），背景回 `0xFFFFFFFF`。
- `cpuPickNearest`（`:311`+）。
- **已知简化**：用高斯**中心点**判覆盖，不铺椭圆（`:18-20`）。
- **2026-10-22 该简化已变成用户报障**：环模式框选时"几个大球明明盖住框内，却一个都选不中——因为它们中心在框外"（`:22-26`）。解法不是铺椭圆（O(覆盖像素数)，20M 上不可行），而是加了 `footprint` 模式：**额外做一次圆-矩形相交判定**（半径 = 2σ 最大轴屏半径），每高斯 O(1)，仍是一趟 O(n)（`:60-68`, `:76-86` 的 `coverIds`）。
- 已搬进 worker：`selection-worker-client.ts:341` 注释 "把 `cpu-pick.ts` 的 O(n) 循环搬进本 worker"；`workers/selection-worker.ts:19, 317-364` 实际调用。

**GPU id 路线现状**：`unified-material.ts:692-760` 已经实现了完整的三步前置（`enableIds` → 资源补 `pcId` 流并填 `[0..numSplats)` → 强制重传 work buffer），`picker.ts:776-813` 也能渲染 id pass。**但默认关闭**：
- `picker.ts:771-774`：`unifiedGpuIdReady` / `unifiedGpuIdDisabled` 两个标志，注释写 "GPU id 路线已判定不可用（unified 的 gsplat 绘制不走 layer mesh instance 路径 ⇒ 引擎 picker 抓不到）"；
- `scene.ts:1115-1118`：`ensureUnifiedMaterialHook` 里**刻意不打开** `scene.gsplat.enableIds`——"那会给每个高斯多申请一条 R32U 流（2000 万点就是 80MB 显存），换不来任何东西"。

⇒ **两条注释互相矛盾**（一条说"探到了能跑"，一条说"判定不可用"）。实际生效的是 CPU 路线。**未核实**哪一条更接近现状（需要真机探针；`docs/进度存档.md` 探针 61-64 是原始记录，本次未展开读）。

### 7.3 这一维度对三个症状的含义

| | UPSTREAM | LOCAL |
|---|---|---|
| 框选（through / 无深度） | GPU compute，1 bit/高斯，与光栅化**同一套**椭圆解码 ⇒ 不会"与画面不一致" | CPU O(n)，中心点 + 可选圆-矩相交 ⇒ **已知会少算**（大高斯中心在框外）、且与 GPU 光栅化有细节偏差（`picker.ts:758-762` 作者自述"越修越乱"的根源） |
| 框选（有深度 / 表面） | GPU id pass + 读图像，零 CPU 数学 | CPU 重实现（2σ/2√2σ、alpha 阈值、遮挡、排序）⇒ 处处可能偏 |
| 环模式显示-隐藏 | `ringSize` / `showGaussians` / `ringSelectionOnly` 是**三个独立 uniform**（`renderer.ts:1053-1056`），ring 归属由 `gaussianId` 区间判定（`projected-splat-shader.ts:256`） | `ringSize` 只在 `camera.mode==='rings'` 时非 0，`centersSize` 需要 `camera.overlay && camera.mode==='centers'` **同时**为真（`scene.ts:1104-1110`）⇒ 环模式下眼睛按钮无效（见 §8 建议 R2） |
| 多模型 | 每 placement 独立 entry 区间 + 独立 `Compute`（`renderer.ts:94-110`） | unified 材质是**按 layer 全局**的，且钩子只取**最后一个** splat 元素（`scene.ts:1007-1008`，注释自述"一期已知边界"）⇒ 多模型时状态贴图/选中色/裁剪盒/环宽全部只反映最后一个元素 |

---

## 8. 可迁移性结论

### 8.1 上游有而本地没有

| # | 能力 | 上游位置 | 本地状态 | 迁移难度 |
|---|---|---|---|---|
| 1 | **排序载荷**（`compactEntries` 随排序置换，行号与槽位解耦） | `projector:486-495`、`renderer.ts:1035-1038` | 用 Patch 3 往 projCache 偷一个字替代 | 中（要改 `sortIndirect` 调用侧） |
| 2 | **运动期随机透明**（不排序、深度测试、1 spp + 2×2 分层解析） | `renderer.ts:405-414, 874-876`、`projected-splat-shader.ts:275-303`、`blit-shader.ts:26-95` | 无（本地只降质：`motion-quality.ts` 的 renderScale/minPixelSize/minContribution） | **高**（要新着色器分支 + blit 解析 pass） |
| 3 | **遮挡剔除**（上一帧逐块最大深度图） | `projector:348-398`、`depth-reduce-shader.ts` | 无 | 中高 |
| 4 | **GPU footprint-intersect 框选** | `footprint-intersect-shader.ts`、`renderer.ts:648-738` | 只有 CPU 等价物（`cpu-pick.ts` footprint 模式） | 中（但要先有 #1） |
| 5 | **仿射 3×3 调色 + palette 纹理**（GPU/CPU 逐位一致、可复合） | `color-grade-chunk.ts`、`color-grade.ts` | 逐通道 saturation/contrast/HSL，落在 compute 常量与片元 | 中 |
| 6 | **`EditorSplatResource extends GSplatContainer`**（流式 Chirp/ChunkSource，懒读静态数据） | `editor-splat-resource.ts:44-60`、`doc-instances.ts:8-45`（每层只存 ~13 B/instance） | 全量物化成 `GSplatData`（`splat-tier.ts:3-5` 自述 1.3 亿 × 56 B = 7.02 GiB） | **很高**（数据结构级） |
| 7 | `fragmentOutputTypes` 由自己声明（无需改引擎片元） | `renderer.ts:164` + `projected-splat-shader.ts` | 必须 Patch 8/8b | 中高 |
| 8 | 深度 pass 分散采样点按 64 px tile 合批读回 | `picker.ts:251-304` | 未核实 | 低 |

### 8.2 本地有而上游没有

| # | 能力 | 本地位置 | 备注 |
|---|---|---|---|
| 1 | **代理层运行时 LOD**（stride 抽样 + 行映射 + state 同步 + 文件原生多 LOD） | `src/lod/lod.ts`、`editor-lod.ts`、`lod-file.ts` | 上游应用层零 LOD（§6.1） |
| 2 | **模型规模 × 设备能力三档预算** | `src/core/splat-tier.ts`、`browse-budget.ts` | 上游只有 `motionBudgetMs` 一个旋钮 |
| 3 | **裁剪盒**（`softEdge` / `cornerMix` / 切面环带 `capWidth/capAlpha` / 逐像素盒内判定） | `unified-shaders.ts:1028-1102`、`camera/crop-box.ts`(42776 B) | 上游无对应物 |
| 4 | **粒子特效**（散射 / 波纹入场 / 爆散收场） | `unified-shaders.ts:290-380`、`unified-material.ts:180-224` | 上游无 |
| 5 | **id 拾取的 pcId 流手填**（补引擎空缺） | `unified-material.ts:725-760` | 上游自带（cache entry 就是 id） |
| 6 | 排序自检 / projCache 可回读（可观测性补丁） | `apply-patches.js:871-977`（Patch 14/14b） | 上游无（因为它不依赖黑盒） |
| 7 | WebGL2 per-instance 主线（两套着色器并行） | `splat-shader.ts`(34 KB) / `splat-shader-wgsl.ts`(40 KB) | 上游 3.0 起只有 WebGPU 一条 |

### 8.3 对三个已知症状的 5 条建议

> 排序：按"预期收益 / 风险"排。每条都注明**改哪个文件**、**工作量**、**风险**。
> 明确标注：以下均为**基于源码的推断**，落地前建议各配一个探针验证前提（本机无法运行，故未验证）。

---

#### R1（症状 A：排序错序 / 移动模型时消失错乱）—— 把行号与顺序彻底从"键"里搬走

**做什么**：仿上游做**排序载荷**。当前 Patch 15 已把键做成满 32 位、决胜位为 0（`compute-gsplat-projector.js:160-163`），所以"深度真值相等 ⇒ 顺序由每帧 `atomicAdd` 槽位决定"这一点**没有任何机制兜住**。上游的做法是让排序**同时置换一个 payload**（`renderer.ts:1035-1037` 的 `compactEntries` 参数），于是并列项的相对顺序 = payload 的输入序 = projector 的 append 序，且**与槽位无关**。

- **改哪里**：
  - `scripts/apply-patches.js` 新增 Patch 16：在 `gsplat-hybrid-renderer.js` 的 `gpuSorter.sortIndirect(...)` 调用处传入一个 payload 缓冲（引擎 2.21.3 的 `ComputeRadixSort.sortIndirect` 是否支持 payload 参数 **未核实**——若不支持，退路是在 projector 里把 `splatId` 写进键的高位并用 Patch 13 的形式 `<< N`，但那样必须同时把 `invRange` 换成相机裁剪面，见 R5 的附注）；
  - 若引擎不支持 payload：改 `compute-gsplat-projector.js:154-163`，把 `sortKey` 从 `bitcast<u32>(max(dist,0))` 改成"20 位线性 near..far 键 + 一段稳定低位置"，并**同时**去掉 `max(dist,0)` 的截断（相机在 AABB 内时会把所有负深度高斯并列到 0，这是 Patch 15 遗留的同类问题）。
- **工作量**：2~3 天（含 A/B 与 `verify-sort-order.cjs` 回归）。
- **风险**：中。改排序键是历史上最容易翻车的一处（`apply-patches.js:284-288` 记录了两次"整体左移"与"原地替换"都翻车）。必须先有"逐像素与主线对照"这类**排序正确性**校验，作者在 `apply-patches.js:308-309` 明确说过现有套件测不到"错但确定"的次序。

---

#### R2（症状 B：右侧环模式"显示/隐藏 Splat"不可用）—— 把两个开关的语义解耦

**做什么**：这是**代码可直读**的一个死开关。当前取值（`scene.ts:1104-1110`）：
```ts
ringSize:    (this.events.invoke('camera.mode') === 'rings') ? 0.04 : 0,
centersSize: (this.events.invoke('camera.overlay') && this.events.invoke('camera.mode') === 'centers') ?
             ((this.events.invoke('camera.splatSize') as number) * devicePixelRatio) : 0,
```
⇒ **`camera.overlay`（眼睛按钮 / 显示-隐藏 Splat）只在 `mode === 'centers'` 时参与**。在环模式下按眼睛按钮，`centersSize` 恒 0，而 `ringSize` 恒 0.04（与 overlay 无关，这是 2026-10-24 特意改成"环画在每一个高斯上"的，见 `scene.ts:1100-1103`）⇒ **环模式下 overlay 完全无效**。

- **改哪里**：`src/scene/scene.ts:1104-1110`（取值条件）；`src/shaders/unified-shaders.ts:771-781`（新增一个独立 uniform，例如 `srGaussiansVisible`）与 `:943-984`（`srCentres` / 环 / alphaClip 三处让路逻辑）、`:1111-1121`（环带绘制）。
- **最小改法**（0.5 天，风险低）：把 overlay 的语义从"中心点叠加层"提升为"高斯填充开关"，环模式只关填充、保留环带 —— 与上游的 `showGaussians` / `ringSelectionOnly` 两个独立 uniform 一致（`renderer.ts:1053-1056`）。
- **工作量**：最小改法 0.5~1 天；若还要对齐上游的三开关语义（填充 / 环归属 / 选中点填充）1.5 天。
- **风险**：低。纯应用层 + 自有着色器，不碰引擎补丁。
- **附带必查**：`scene.ts:1007-1008` 只取**最后一个** splat 元素 ⇒ 多模型场景下这条通路的所有 uniform（状态贴图、选中色、裁剪盒、环宽、中心点大小）**全部只反映最后一个模型**。如果用户的场景有 >1 个 splat，"显示-隐藏"看起来"不可用"可能就是这个原因。建议一并改成按 layer 逐个安装（材质本来就是按 layer 建的，`unified-material.ts:282-292`）。

---

#### R3（症状 C：大模型卡顿）—— 给 unified 通路补上"运动期不排序"

**做什么**：这是本次对比里**最尖锐**的一条。本地那套 `SORT_MOVE_DEG = 0.75` + `sorter.setCamera` 闸门 + 停手补帧（`splat.ts:101, 1453-1476, 1907-2100`）**在 unified 通路上完全不执行** —— `onPreRender` 第 1925 行就 `return` 了（`instance` 为 null）。所以 WebGPU/unified 下相机一动，每帧都是完整"重投影 compute + 基数排序"，唯一的豁免是 Patch 7 的"什么都没变就复用"。

上游对同一问题的答案是**运动帧根本不排序**（`renderer.ts:874-876` → `setStochastic(true)` → `BLEND_NONE` + `depthWrite`，靠深度测试解可见性）。

- **改哪里**（两条路线，可只做前者）：
  - **R3a（低成本，1~2 天，风险中）**：在 `scripts/apply-patches.js` 的 Patch 7 旁边加一个"运动期降频重排"开关 —— 当 `srSortKey` 里加一项"运动标志"（由 `src/core/motion-quality.ts` 的 `moving` 状态经 `globalThis` 传进引擎），运动期间只跑 `projector.dispatch()` 不跑 `gpuSorter.sortIndirect()`（沿用上一帧顺序）。视觉代价是运动帧排序滞后，静止后第一帧恢复精确 —— 与上游"settle 出干净帧"同一取舍。**必须先验证** Patch 5 当年踩的坑（`apply-patches.js:282-283`：跳过分配会让间接绘制槽位被同帧别的 pass 覆盖 ⇒ 模型不画），Patch 7 已处理这条（`:328-332` 保留每帧槽位获取与 `writeIndirectArgs`），所以 R3a 的前提是**照抄 Patch 7 的结构**，只把 `sortIndirect` 那一步的条件换掉。
  - **R3b（对齐上游，5~8 天，风险高）**：实现随机透明 —— `projected-splat-shader.ts` 等价分支（哈希 + 概率丢弃 + `alpha=2` 哨兵）+ blit 解析 pass。收益最大（彻底不需要顺序），但要新增一条 blit 通路与 2×2 分层抖动。
- **工作量**：R3a 1~2 天；R3b 5~8 天。
- **风险**：R3a 中（排序滞后在运动期可接受，但"槽位覆盖 ⇒ 不画"是历史翻车点）；R3b 高（新 pass、新哨兵语义、导出/拾取都要跟着改 —— 上游为此专门写了 `lockedRenderMode` 强制走排序路径，`projected-splat-shader.ts:300-301`）。

---

#### R4（症状 C 的第二杠杆 + 症状 A/框选正确性）—— 把框选从 CPU 搬到 GPU compute

**做什么**：本地 `cpu-pick.ts` 已经是"认账的近似"（`:18-26`：中心点判定会少算，footprint 模式是补救）。上游的做法是**同一个 compute 里精确重建椭圆**（`footprint-intersect-shader.ts:51-68`，解码与渲染/拾取 shader **逐行相同**），输出 1 bit/高斯。20M 上这是一趟 GPU 调度 + 一次 ~2.5 MB 读回，而不是主线程/worker 里的一趟 O(n)。

- **改哪里**：新增 `src/splat/footprint-pick.ts`（照抄 `footprint-intersect-shader.ts`，把 `cacheA/cacheB` 换成引擎 projCache 的 12 word 布局）；`src/scene/picker.ts:639-760` 的 CPU 分支降级为回退；`src/workers/selection-worker.ts:317-364` 保留作降级路径。
- **前置依赖**：**必须先有 R1**。本地的 projCache 是"按排序槽位"写的（`compute-gsplat-projector.js:195-226`，`base = cacheIdx * 12`），而 compute 需要"按行号/entry 取样"才能和拾取结果的 id 对上。没有 payload 缓冲，就只能像现在这样在 CPU 上重算一遍投影。
- **工作量**：3~5 天（含 BindGroupFormat / UniformBufferFormat 搭建，上游这段是 `renderer.ts:648-680`）。
- **风险**：中高（新 compute 通路 + 与现有 id 语义对齐；不过它只读 projCache，不改渲染，翻车面可控）。

---

#### R5（症状 A 的"消失错乱" + 长期可维护性）—— 把双附件合法性从"打补丁"变成"自持材质"

**做什么**：本地的双附件合法性靠 Patch 8/8a/8b（改引擎共享片元 `frag/gsplat.js` + 注入 `fragmentOutputTypes`），而每帧还要靠 `ensureUnifiedMaterial` 重装（`unified-material.ts:459-618`）。这留下一个已知的一帧窗口（`:369-381`：第一帧仍是单输出片元 ⇒ 管线无效警告）与一个"每帧 hashSource + 整块替换 shaderDesc"的稳态成本。

同时，"移动模型时消失错乱"有一条**代码可见的帧序嫌疑**：`scene.ts:975-987` 的调用顺序是
```
onPreRenderInner()            // 先
ensureUnifiedMaterialHook()   // 中
ensureUnifiedTransformRefresh()  // 后 —— 这里才 invalidate({workBuffer:true})
```
而 `world.invalidate({ workBuffer: true })` 要到**下一帧的 `bake()`** 才真正重建（`unified-material.ts:637-641` 引用的引擎代码），但 `__SPLATROOM_TRANSFORM_VERSION__` 在这里**立刻就 +1**（`scene.ts:970-971`）⇒ Patch 7 的复用 key 立即失效 ⇒ **本帧就会用新的相机/矩阵去重投影一份旧的工作缓冲**（Patch 9 的调色板矩阵是在 copy-to-workbuffer 里乘的，工作缓冲没重建就还是旧中心）。**未核实**这是否就是用户的"消失"，但它是一个可以一行探针证伪的具体机制（对比 `__SPLATROOM_TRANSFORM_VERSION__` 变化的那一帧与 work buffer 实际重建的那一帧）。

- **改哪里**（分两步）：
  - **R5a（1 天，风险低）**：把 `ensureUnifiedTransformRefresh()` 挪到 `ensureUnifiedMaterialHook()` **之前**，并让它只在"重建真的落地"之后才 +1 变换版本（用一个"待重建"标志在下一帧的 hook 里比对 `world.currentVersion` / workBuffer 身份）。文件：`src/scene/scene.ts:948-987`、`src/splat/unified-material.ts:655-690`。配一个探针（记录版本号变化帧 vs `applyWorkBufferUpdates` 返回 `sortNeeded` 的帧）。
  - **R5b（3~4 天，风险中高）**：把 unified 材质的所有权拿过来 —— 不再依赖 `copyMaterialSettings` 的每帧覆盖，改为在 `material:created` 之后**替换渲染器持有的材质对象**（而不是替换它的 `shaderDesc`），或直接接管 `GSplatHybridRenderer` 的 `_material`（上游等价物：`renderer.ts:164` 自己 `new ShaderMaterial`）。这样 Patch 8/8b 可以退役。
- **工作量**：R5a 1 天；R5b 3~4 天。
- **风险**：R5a 低（纯调用顺序 + 一个标志位）；R5b 中高（`material:created` 时刻已在 pass 编码中，作者已实测"立刻换会更糟，3 → 9 条错误"，`unified-material.ts:376-378`）—— 所以 R5b 真正可行的形态是"**在更早的时机建我们自己的材质**"，而不是在回调里换。

---

### 8.4 建议优先级

| 顺序 | 建议 | 对应症状 | 工作量 | 风险 | 预期收益 |
|---|---|---|---|---|---|
| 1 | **R2** 环模式 overlay 解耦（+ 多模型按 layer 装材质） | B | 0.5~1.5 d | 低 | 直接消掉一个死开关 |
| 2 | **R5a** 变换刷新与 work buffer 重建的帧序对齐 | A | 1 d | 低 | 可能是"消失错乱"的直接原因 |
| 3 | **R3a** unified 运动期跳过基数排序 | C | 1~2 d | 中 | 20M 上"每帧都重排"这一项直接归零 |
| 4 | **R1** 排序载荷（或相机裁剪面归一化 + 低位置决胜） | A | 2~3 d | 中 | 消除并列逐帧摆动 |
| 5 | **R4** GPU footprint-intersect 框选（依赖 R1） | C + 框选正确性 | 3~5 d | 中高 | 20M 框选从 O(n) CPU 变成一趟 compute |

---

## 附录 A：本次实际读过的文件（可追溯）

**LOCAL**
- `src/splat/unified-material.ts`（全文结构 + `:45-134`、`:459-618`、`:692-760`）
- `src/shaders/unified-shaders.ts`（`:1-314`、`:500-614`、`:766-810`、`:1111-1143` + 全文 grep）
- `src/splat/splat.ts`（`:386-470`、`:1426-1510`、`:1905-2054` + 全文 grep）
- `src/scene/scene.ts`（`:925-1044`、`:1085-1134` + 全文 grep）
- `scripts/apply-patches.js`（`:63-152`、`:268-483`、`:481-625`、`:676-870`、`:936-1095`）
- `src/splat/cpu-pick.ts`（`:1-90`）
- `src/scene/picker.ts`（`:758-837` + 全文 grep）
- `src/core/splat-tier.ts`（`:1-60`）、`src/core/browse-budget.ts`（`:1-40`）、`src/core/motion-quality.ts`（`:1-45`）
- `src/lod/lod.ts` / `editor-lod.ts` / `lod-file.ts`（全文 grep + 关键注释段）
- `node_modules/playcanvas/build/playcanvas/src/scene/gsplat-unified/gsplat-projector-constants.js`（全 6 行）
- `node_modules/playcanvas/build/playcanvas/src/scene/shader-lib/wgsl/chunks/gsplat/compute-gsplat-projector.js`（`:118-177`、`:195-227` + grep）
- `node_modules/playcanvas/.../gsplat-unified/gsplat-hybrid-renderer.js`（grep `:262-329`）
- `node_modules/playcanvas/.../gsplat-unified/gsplat-sort-bin-weights.js`（全文 81 行）

**UPSTREAM**（`_tmp/ss330/supersplat-3.3.0`）
- `src/projected-splat-renderer.ts`（`:1-130`、`:200-239`、`:400-459`、`:640-739`、`:990-1064` + 全文 grep）
- `src/shaders/projected-splat-projector-shader.ts`（`:88-207`、`:255-404`、`:445-499`）
- `src/shaders/projected-splat-shader.ts`（`:1-120`、`:198-327`）
- `src/shaders/footprint-intersect-shader.ts`（全文 117 行）
- `src/shaders/color-grade-chunk.ts`（全文 55 行）
- `src/picker.ts`（全文 328 行）
- `src/camera.ts`（`:520-619`）
- `src/editor.ts`（`:415-459`）
- `src/gaussian-instances.ts`（`:1-110`）、`src/editor-splat-resource.ts`（`:1-60`）、`src/doc-instances.ts`（`:1-45`）、`src/splat.ts`（grep）
- `node_modules/playcanvas/.../gsplat-unified/gsplat-lod-table.js`（`:1-70`）
- 两端 `node_modules/playcanvas/package.json`（版本 2.22.1 / 2.21.3）与 `gsplat-unified/` 目录清单

## 附录 B：明确"未核实"的点

1. `unified-shaders.ts:546-585` 的 `uniform saturation / contrast / uProbeGain` 在投影 compute 里到底读不读得到值（`:553-556` 的注释说"没有槽位 ⇒ 永远读到 0"，但代码仍在读；`SR_BAKE` 的存在暗示注释是对的）。需要真机探针。
2. GPU id 拾取路线是否真的可用：`unified-material.ts:692-760`（实现了三步前置，注释说"探到了"）vs `picker.ts:773`（注释说"已判定不可用"）**互相矛盾**。需要真机探针（`docs/进度存档.md` 探针 61-64 未展开读）。
3. playcanvas 2.21.3 的 `ComputeRadixSort.sortIndirect` 是否支持 payload 参数（R1 的前置条件）。本次只读了调用侧 `gsplat-hybrid-renderer.js:326-335`，未读 `ComputeRadixSort` 实现。
4. "移动模型时消失错乱"是否就是 R5a 描述的帧序窗口（`scene.ts:970-971` 立即 +1 vs `world.invalidate` 下一帧才重建）。有代码依据，但未运行验证。
5. `SORT_MOVE_DEG` / `sorter.setCamera` 闸门在 `?unified=0`（WebGL2 主线）下的实际效果与 20M 实测数字 —— 本次只做源码阅读，未跑探针。
6. 上游 `gsplat-octree.js` / `gsplat-budget-balancer.js` 在 2.22.1 与 2.21.3 之间是否被 Supersplat 的加载路径间接使用（两者都不 `import`，但 `GSplatContainer` 内部可能有懒加载）。本次只 grep 了 `src/`，未读引擎 `gsplat-octree-instance.js` 全文。
