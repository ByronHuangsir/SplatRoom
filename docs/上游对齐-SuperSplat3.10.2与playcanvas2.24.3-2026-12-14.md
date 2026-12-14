# 上游对齐：SuperSplat 3.10.2 × playcanvas 2.24.3（2026-12-14）

> 本文是 V4 升级的新起点。**它推翻了 2026-11-19 那批文档里的两个前提**（"本机无外网"、"上游最新 = 3.3.0 / 引擎目标 = 2.22.1"）。
> 三份上游材料已落盘：`_tmp/upstream-2026-12-14/`（SuperSplat v3.10.2 源码、playcanvas 2.24.3 源码树、补丁体检沙盒）。

---

## 0. 两处事实更正（先纠错）

| 项 | 11-19 文档里的说法 | 实际 |
|---|---|---|
| 日期 | 全文按 **2026-11-19** 记 | 今天是 **2026-12-14**（上次梳理是 11-19，中间隔 25 天）。V4 建于 12-14 21:03、基线提交 21:07、Patch 16 21:09 |
| 出网 | "本机 shell 无外网，全部超时" | **网络可用**。真凶是：① **git 全局代理指向死端口**（`http.proxy=http://127.0.0.1:10808`，Clash 现在监听 **7877**）；② **`raw.githubusercontent.com` / `codeload.github.com` 直连不通**（10s 收 0 字节），必须走代理；③ 11-19 那晚 `Invoke-WebRequest` 的三次超时是**瞬时抖动**（今天同命令 0.1~0.35s 全 200）。DNS、路由、系统代理（Clash Plus / MyClashCore，`127.0.0.1:7877`）都正常 |
| 上游版本 | SuperSplat 最新 = 3.3.0；引擎目标 = 2.22.1 | **SuperSplat 最新 = v3.10.2（2026-12-04）**；**playcanvas 最新 = 2.24.4（12-09）**，SS 3.10.2 锁 **2.24.3** |

用网姿势（不改系统配置）：
```powershell
curl.exe -x http://127.0.0.1:7877 ...
git -c http.proxy=http://127.0.0.1:7877 ...
# 永久修（把死端口 10808 改掉）：
git config --global http.proxy http://127.0.0.1:7877
```

---

## 1. 上游跑出去多远

| 项 | 我们的现状 / 停放快照 | 上游最新 |
|---|---|---|
| SuperSplat | **v3.3.0**（9-14 发布，10-13 下载） | **v3.10.2**（12-04） |
| playcanvas | **2.21.3**（07-29） | **2.24.4**（12-09）；SS 3.10.2 锁 **2.24.3**（11-xx） |
| `@playcanvas/pcui` | 6.1.4 | **6.2.0** |
| `@playcanvas/splat-transform` | ^3.4.0 | **3.13.1** |
| src 下 `.ts` 数 | 155（3.3.0） | **179** |
| `projected-splat-renderer.ts` | 59 KB | **93.3 KB / 1825 行** |
| 新增的渲染侧文件 | — | **`shaders/projected-splat-visibility-shader.ts`**、**`shaders/stochastic-warp-chunk.ts`**、**`shaders/stochastic-warp-resolve-shader.ts`** |
| 引擎 gsplat-unified 新文件 | — | **`gsplat-lod-tree.js`**、**`gsplat-lod-colors.js`**、`gsplat-hybrid-renderer-scratch.js`（`gsplat-lod-table.js` 又被换掉） |

v3.3.0 → v3.10.2 的 release（与我们一起看的重点）：

| 版本 | 日期 | 要点 |
|---|---|---|
| v3.3.1 | 09-21 | 改进 stochastic resolve + 实验性视口 warping |
| v3.4.0-3.4.2 | 09-23 | 单程 PLY 加载、依赖升级 |
| v3.5.x | 10-02-05 | 导出文件名校验、发布限额预检 + 重试 |
| v3.6.0 | 10-21 | 依赖全量更新、两点垂直对齐 |
| v3.7.0 | 10-26 | 变换/颜色面板 copy-paste、typed… |
| v3.8.0-3.8.1 | 11-11-12 | ESLint config v3 迁移、`?load=` 文件名 |
| v3.9.0-3.9.2 | 11-17~11-19 | 多文件导入审查 + drop 目标；**≥1M 发布带 LOD、去掉 SH band 滑块**；导出对话框不再被挂起的保存目录卡住 |
| v3.10.0-3.10.2 | 12-01~12-04 | 选中色 alpha 作为 tint 强度；**经典 3DGS PLY 布局 / PNG 序列渲染 / Shift+drag pivot / 三分法网格 / FOV 滑块修复**；选中以 tint 显示而非标记 |

---

## 2. 三条"上游已经替我们做掉"的发现（本轮最重要）

### 2.1 引擎现在有**满精度单调深度键** `logSortKey` → 我们的 Patch 15 可以退役

`scene/shader-lib/wgsl/chunks/gsplat/compute-gsplat-projector.js:150-169`（2.24.3）：

```wgsl
let s = dot(center - uniforms.cameraPosition, uniforms.cameraDirection);
if (uniforms.maxSortKey != 0u) {
    sortKey = logSortKey(max(-s, 0.0));            // ← 默认透视路径走这里
} else {
    ... 分箱量化（只剩 ortho / fisheye 走）...
}
```

```wgsl
fn logSortKey(value: f32) -> u32 {                  // :62
    let bits = bitcast<i32>(value) - uniforms.sortKeyMinBits;
    let keyFromNear = clamp(f32(bits) * uniforms.sortKeyScale, 0.0, f32(uniforms.maxSortKey));
    return uniforms.maxSortKey - u32(keyFromNear);
}
```

- 开关：`gsplat-projector.js:433` `const logKeys = !stochastic && (radialMode || !orthographic && !fisheyeMode);`
  ⇒ **默认平面透视渲染就走 log 键**，分箱只剩 ortho/fisheye。
- 极性：`maxSortKey - keyFromNear` ⇒ **近 = 大键**，与我们的 Patch 15 同向，与 2.21.3 的旧分箱键也同向 ⇒ 我们 11-19 那份"方向别取反"的更正依然成立。
- 结论：**Patch 15（IEEE754 保序 u32）在 2.24.3 上不必保留**——上游这套等价（甚至更省，键宽按 `numBits` 收）。PATCH 15 的锚点失效正是因为它要改的那段代码已经换了实现。

### 2.2 引擎内建 **stochastic 模式**（运动帧根本不排序）→ 我们想要的 A4/R3a 免费获得

- 投影器：`if (uniforms.stochastic != 0u) { sortKey = projected.splatId; }`（`:147-148`）
- 渲染器：`gsplat-hybrid-renderer.js:242-243` `const stochastic = !!params.stochastic && !isPicking; this._ensureGpuPipeline(!stochastic);`
  `:257` `const sortIndirectInfo = stochastic ? noSortIndirectInfo : gpuSorter.prepareIndirect();`
  `:306` `if (stochastic) return projector.sortKeys;`（**跳过排序**）
- 顶点着色器：`vert/gsplatHybrid.js:51-54` `#ifdef GSPLAT_STOCHASTIC ... output.stochasticId = sortedIndices[order];`
- 材质：`GSPLAT_STOCHASTIC` define（`:84,133-134`）

⇒ 我们 11-19 建议的"运动期跳过基数排序"（A4）**不用自己打补丁了**：直接驱动 `params.stochastic`。
⚠️ 但要注意：这跟 SuperSplat 的做法一致（它 3.10.2 里 `stochastic` 出现 57 次，还有自己的 `stochastic-warp-*` 着色器），
而我们 2026-09-22 那版"运动期随机透明"是**自己实现**的、因观感问题休眠。升级后用引擎版要重新过眼。

### 2.3 LOD 体系又换代：`gsplat-lod-table.js` → `gsplat-lod-tree.js` + `gsplat-lod-colors.js`

2.22 引入的 `gsplat-lod-table` 在 2.24.3 里已被 `lod-tree` 取代（预算均衡器仍在：`gsplat-budget-balancer.js` 3.7 KB）。
⇒ 我们 11-19 按 2.22.1 写的"升级收益/门票"清单要按 **2.24.3** 重算。

---

## 3. 补丁锚点体检（在 2.24.3 源码树上实跑）

做法：把 2.24.3 的 `build/playcanvas/src` 拷进沙盒（2777 文件），配上我们的 `patches/` 与 splat-transform/eslint 目标文件，
在沙盒里跑 `node scripts/apply-patches.js`（不留痕于真实工程）。

**结果：APPLIED 11 / OK 1 / FAIL 6 / SKIP 2（exit=1）**

| 补丁 | 2.24.3 上 | 原因 / 该怎么办 |
|---|---|---|
| 3 / 3a | ✅ APPLIED | `projCache[base+8] = splatId`、`CACHE_STRIDE` 8→9 仍然命中（`{CACHE_STRIDE}` 仍在 `compute-gsplat-projector.js:198`） |
| 3b（`constants.js` 那份） | ❌ FAIL | **无害**：2.24.3 的 `constants.js` 已经**不再导出 `CACHE_STRIDE`**（只剩 `ALPHA_VISIBILITY_THRESHOLD` / `SPLAT_BUDGET_DEFAULT`），那条"两处必须一致"的历史包袱自动消失 ⇒ **删掉 3b 的子步骤**即可 |
| 7 / 7a-c | ❌ FAIL（`fn=0 skip=0`） | 签名变了：`sortAndProjectForCamera(..., alphaClip, **isPicking**, isStereo, params)`（2.21.3 叫 `pickMode`），且 `if (pickMode) { this.device.submit(); }` 那段被删 ⇒ **机械重锚**（顺带要避开新的 `if (stochastic) return ...` 提前返回） |
| 13 | ❌ FAIL | 本来就是**死代码**（被 15 覆盖）⇒ **删除** |
| 14 / 14b | 14 ❌ / 14b ✅ | 14 的 hybrid 锚点随 7 一起变；14b（`projCache` 加 `COPY_SRC`）仍命中 |
| 15 | ❌ FAIL（`quant=false key=false`） | **不是坏消息**：要改的分箱代码已被 `logSortKey` 取代（§2.1）⇒ **退役** |
| 16 | ❌ FAIL | 锚点是 Patch 7 的产物 ⇒ 7 重锚后自动恢复 |
| 8 / 8a / 8b | ✅ APPLIED | 双附件写入仍在；但注意 2.24.3 的 `frag/gsplat.js:104-108` 有 `SCENE_TEXTURE_DEPTH → writeSceneTextureDepth(&output, ...)`（**仍会写 `color1`**）⇒ ④ 的裁决还在 |
| 9 / 10a / 10b / 11 | ✅ APPLIED | 调色板、`CACHE_STRIDE` 9→12、世界中心、视口回退都还命中 |

⇒ **可迁移性比 11-19 预估的好**：需要动手的实质只有 **Patch 7/16 重锚** + **退役 13/15** + **删 3b 子步**；其余 11 个补丁原样过。

---

## 4. 仍需处理的四项（升级的实际工作量）

| # | 项 | 证据（2.24.3） |
|---|---|---|
| 1 | **重锚 Patch 7 + 16**（并决定是否干脆让位给 stochastic） | 见 §3 表；`gsplat-hybrid-renderer.js:167,229,242-243,257,306` |
| 2 | **重抽 `unified-shaders.ts` 的顶点**：2.24.3 的 `vert/gsplatHybrid.js` 多了 `uniform projectionFlipY: f32`（`:9`，`:114` 乘到 y 上）与 `stochasticId` varying（`:25-26,51-54`） | 我们是 2.21.3 那份的逐字拷贝 |
| 3 | **`output.color1` 归谁**：`frag/gsplat.js:104-108` 的 `SCENE_TEXTURE_DEPTH` 分支仍写 `color1`，与我们的描边/衬底 RT1 冲突 | 设计裁决（未变） |
| 4 | **`SPLAT_BUDGET_DEFAULT = 1e6`** 仍在（`constants.js`），`component.splatBudget` 仍是**空 setter**（`component.js`，`lodBaseDistance`/`lodMultiplier` 却恢复了实现） | 必须显式设 `scene.gsplat.splatBudget` |

---

## 5. 下一步建议（按顺序）

1. **把目标定为 playcanvas 2.24.3 + SuperSplat 3.10.2**（不是 2.22.1/3.3.0）。npm 现在通了：`npm install playcanvas@2.24.3 --save-exact`（或从 `_tmp/upstream-2026-12-14/pc243` 直接拷源码树，离线也行）。
2. **先做"补丁精简"再换版本**：删 Patch 13、退役 Patch 15、删 3b 子步（这三件与版本无关，先做掉能少踩两个失败点）。
3. 换版本 → 重锚 Patch 7/16 → 重抽 `unified-shaders.ts` 顶点 → 裁决 color1 → 设预算。
4. 验收沿用现有套件（`verify-sort-order --gpu=both`、`verify-ring-pick-spec`、`verify-gs-view`、`verify-model-renders`），另加**新增的验收点**：`__SPLATROOM_REUSE_STATS__`（LOD 换层帧必须 `reuseRefused` 而非 `reuse`）、以及"stochastic 运动帧不出脏帧"的肉眼确认。
5. 若上游那套 `logSortKey` 在真实模型上表现不如我们 Patch 15（尤其顶部共面场景），保留我们键的退路：在 `logSortKey` 分支旁留一个 `SR_` 开关即可 —— 但默认先信上游。

## 6. 本轮落盘物

| 物 | 路径 |
|---|---|
| SuperSplat v3.10.2 源码 | `_tmp/upstream-2026-12-14/supersplat-3.10.2/`（2.3 MB tar，179 个 `.ts`） |
| playcanvas 2.24.3 源码树 | `_tmp/upstream-2026-12-14/pc243/package/build/playcanvas/src`（2777 文件） |
| 补丁体检沙盒（已部分打补丁，可复跑） | `_tmp/upstream-2026-12-14/anchor-check-pc243/` |
| 本文 | `docs/上游对齐-SuperSplat3.10.2与playcanvas2.24.3-2026-12-14.md` |
