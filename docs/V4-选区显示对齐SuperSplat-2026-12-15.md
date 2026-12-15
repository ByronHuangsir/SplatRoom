# V4 选区显示与模式条菜单对齐 SuperSplat（2026-12-15）

> 目标：显示模式（Markers / Markers Only / Tint Selection / Outline Selection / Splat Colors
> / marker size）和选择逻辑（Centers / Rings / X-Ray）都与 SuperSplat 一致，同时保留
> SplatRoom 自己的三轴选区边界控制。

## 1. SuperSplat 的显示语义

SuperSplat 当前默认值（实现与 Color and Appearance 文档）：

| 开关 | 默认 | 效果 |
|---|---|---|
| Markers | 关 | 默认不画中心点/环 |
| Markers Only | 关 | 开 Markers 时 gaussians 仍可见 |
| Tint Selection | 开 | 选中 gaussians 用 selected color 填充（默认黄色） |
| Outline Selection | 关 | 默认不画选区轮廓 |
| Centers / Splat Colors | 关 | 未选中中心点用 unselected color |
| Rings / Splat Colors | 开 | 未选中环用 gaussian 自己的颜色 |
| Center Size | 2 | 中心点直径（像素） |
| Ring Thickness | 4 | 环宽 |

- Tint Selection 和 Outline Selection **互相独立**，可以同时开启，也可以都关闭。
- 两者都关闭、Markers 也关闭时，选区回退为显示**选中的标记**。
- 选中的标记始终使用 selected color；Splat Colors 只决定未选中标记用高斯本色还是
  unselected color。
- 切换 Centers/Rings 不会自动修改 Markers 或 X-Ray。

### 模式条长按菜单

- 长按 **Centers**：Center Size、Splat Colors。
- 长按 **Rings**：Ring Thickness、Splat Colors。
- 长按 **Markers**：Markers Only、Tint Selection、Outline Selection。
- 短按保持原来的动作（切模式 / 开关 Markers）。
- Tooltip 现在包含控件说明和 “长按打开选项” 提示。

## 2. SplatRoom 实现

### 2.1 UI

- `src/ui/mode-toolbar.ts` 实现长按（400ms）flyout；短按仍是原来行为。
- 新增状态与偏好：
  - `view.selectionColor`（默认 true）
  - `view.markersOnly`（默认 false）
  - `view.ringSize`（默认 4，范围 1–50）
  - `view.ringsUseGaussianColor`（默认 true）
  - 原有 `view.outlineSelection` 默认 false、`view.centersUseGaussianColor` 默认 false、
    `camera.splatSize` 默认 2 保持不变。
- Markers 长按菜单中的 “轮廓选择” 在中文里沿用 SplatRoom 既有说法，英文仍为
  “Outline Selection”（其余语言取自 SuperSplat 翻译）。
- 原有 Settings 面板里的“轮廓选择”仍保留并与模式条菜单同步。

### 2.2 渲染

- **中心点覆盖层统一**：中心点始终由 `SplatOverlay` 绘制（WebGL2 与 unified WebGPU 都一样），
  `centersSize` 在 unified 材质里保持 0。这样 Markers 打开时是“gaussian + 中心点”，
  Markers Only 打开时才隐藏 gaussian。
  - 顺带修复了 V4 之前 `verify-centers-overlay` 在 WebGPU 上的既知失败（unified 之前把每个
    gaussian 压成中心点，画面只剩 3% 亮点）。
- **Tint / Outline 解耦**：主着色器只由 Tint Selection 决定是否乘 `selectedClr`；轮廓后处理只由
  Outline Selection 决定；两者可同时开启。衬底后处理只在 Tint 开、Outline 关、且非 Markers Only
  时运行。
- **Markers Only**：主轴/多后端片元都加同一个 `markersOnly` 开关：中心模式把高斯填充 alpha
  清零（让中心点覆盖层显示），环模式只保留环带；同时禁用轮廓/衬底后处理。主线 GLSL/WGSL
  与 unified 三条片元路径都实现了。
- **Markers 回退**：Tint、Outline、Markers 都关时：
  - 中心模式：`SplatOverlay` 打开并只画选中的中心点（`selectedOnly`）。
  - 环模式：环带着色只在选中 gaussian 上输出（`ringSelectedOnly`），gaussians 照常显示。
- **环标记**：
  - 环宽用 `view.ringSize * 0.01`，默认 4 等于原来的 0.04，保持旧默认观感。
  - 选中环使用 selected color；未选中环在 Splat Colors 开时用高斯颜色，关闭时用
    unselected color。主线/unified 两套片元都接入。
- **选择逻辑与边界控制**：Centers/Rings/X-Ray 和 SplatRoom 三轴范围滑块完全沿用上一轮实现，
  此次没有改动。

## 3. 验证

新增 `docs/verify/verify-mode-flyouts.cjs`（`npm run verify:mode-flyouts`）：
- 长按 Markers/Centers/Rings 打开各自 flyout，短按不会误开；
- flyout 位于模式条下方并右对齐；菜单项显示本地化名称；
- Markers 菜单的三项开关独立生效并保持菜单打开；中心/环菜单同样可操作；
- 初始默认值为 Markers 关、Tint 开、Outline 关、Marker Only 关、Center Size 2、
  Splat Colors（Centers）关、Ring Thickness 4、Splat Colors（Rings）开。
- **10/10**（WebGPU）。

`docs/verify/verify-selection-display.cjs`（`npm run verify:selection-display`）：

| 检查 | WebGPU | WebGL2 | WebGPU `?unified=0` |
|---|---|---|---|
| 默认 Outline 关 / Markers 关 | 通过 | 通过 | 通过 |
| 默认选区为黄色填充 | 67.33% | 68.08% | 68.07% |
| Tint 关 + Outline 开（仅轮廓） | 11.19% | 10.66% | 10.66% |
| Tint、Outline、Markers 都关时回退为选中标记 | 2.89% | 2.89% | 2.89% |
| Rings 回退选中环标记 | 15.33% | 26.07% | 21.31% |
| Markers 开：gaussians 仍可见 / Markers Only 隐藏 | lit 74.2% → 5.4% | 74.6% → 5.4% | 74.6% → 5.4% |
| Rings Markers Only（仅环） | mean 88.7 → 41.1 | 92.3 → 58.6 | 91 → 51.5 |
| 无 console/page error | 通过 | 通过 | 通过 |

- **9/9**（上述三个后端配置）。
- `verify-mode-toolbar`：WebGPU/WebGL2 均 **20/20**，选择计数与三轴边界控制保持上一轮结果。
- `verify-centers-overlay`：WebGPU/WebGL2 均 **5/5**（之前的 WebGPU 已知失败已消失）。
- `verify-selection-overlay`：WebGPU/WebGL2 均 **3/3**。
- `verify-rings-pick`、`verify-ring-pick-spec`、`verify-model-renders` 全部 failed 0。
- `npm run check` / `npx rollup -c` 通过。

## 4. 说明

- 如果浏览器仍保留上一版保存的偏好（例如手动打开过“轮廓选择”），偏好会继续生效；在模式条
  长按 Markers 里关掉，或在设置里关闭即可。新导入模型仍默认 Markers 关、Tint 开、Outline 关。
- SplatRoom 的环宽内部单位与 SuperSplat 的像素级 Ring Thickness 并非逐像素同一标尺；这里用
  `value * 0.01` 映射，默认 4 对应旧版 0.04，保持默认观感一致。
- 选区逻辑（Centers/Rings/X-Ray）与 SplatRoom 选区边界滑块是两条独立层次：
  前者决定基础命中集合，后者在此基础上继续收窄；footprint 模式只能收窄、不能加回主手势之外
  的高斯。

## 5. 追加（2026-12-15 晚）：选中后整屏变色 —— 拾取改写了共享投影缓存

用户截图：3M 点模型（X-Ray 关、Rings、Markers 开）框选 17,494 个高斯后，选中的矩形是正常
黄色，但**其余未选中的高斯全部变成红色**；相机动一下（触发重新投影）就恢复。状态栏
`已锁定 0 / 已删除 0`，不是状态位错误。

根因不在选择掩码，而在引擎侧：GPU id 拾取会以 **pick 布局**重新投影并写入共享的
`projector.projCache`（word 6 从颜色 rg 变成 pcId，word 7 的蓝通道被写成 0）。
SplatRoom Patch 7/16 的正常投影复用只比较相机/世界/LOD 指纹——拾取后这些键没变，
下一帧正常绘制便继续复用这份 pick 布局缓存。未选中高斯颜色因此被 pcId 取代（在灰色测试
模型上蓝色通道整片跌到 0，表现为整屏发黄；在真机 3M 场景上表现为整屏泛红），选中高斯
因为 `selectedClr` 完全覆盖颜色反而看起来正常。相机再动一下令复用键失效，才恢复原色。

修复是引擎 Patch 20（`scripts/apply-patches.js`）：进入 `preparePickingView` 时清空正常帧的
`_srSortedIndices` / `_srSortKey`，确保拾取后的下一个正常帧一定重新投影。代价仅为每次拾取后
多一次正常投影，持续浏览帧不受影响。

回归：`docs/verify/verify-pick-projection-color.cjs`（`npm run verify:pick-color`）把
`test-model.ply` 在内存中改成中性灰，走真实的表面框选（X-Ray 关），检查选框左侧未选中区域
仍保留蓝色通道、选区中心仍被选中色染色。修复前左侧灰色整片变黄（B≈0），修复后 B 约为 R 的
80%；`npm run check` / 构建通过。

## 6. 追加（2026-12-15 晚）：环模式/表面拾取漏掉近处淡高斯 —— pick alphaClip 太严

用户反馈（颜色恢复正常之后）：**Rings + X-Ray 关（表面）**时，点击近处高斯命中不了，正常
应该从最近的高斯命中。这正是环模式里大量半透明雾状高斯（环可见、本体很淡）的情形。

根因：引擎的 GPU id pass 在**投影阶段**用 `scene.gsplat.alphaClip`（默认 0.3）剔除整颗
高斯，而正常前向渲染（SplatRoom 的环也让路）用的是 `alphaClipForward`（默认 1/255）。
因此峰值 alpha 落在 (1/255, 0.3) 的高斯：

- 正常画面里环照常显示（环带固定 0.6，不看 alphaClipForward）；
- id pass 投影却把整颗高斯剔掉 ⇒ 该像素上最前面的“淡高斯环”没有 id；
- 点击就穿透到更远一层的不透明高斯，或者没有任何命中。
  状态栏/选择掩码都没问题，看上去就是“近处高斯选不中”。

Patch 18 只放松了 pick **材质**的 alphaClip，让四边形不被裁、片段不被 discard；但它没有改变
投影器在 `pickParams.alphaClip` 上做的整颗剔除，所以之前仍然漏掉淡高斯。

修复（SplatRoom 侧，`Picker.renderUnifiedIdPass`）：在渲染 id pass 期间临时把
`scene.gsplat.alphaClip` 调到与前向相同的可见阈值
`max(1/255, scene.gsplat.alphaClipForward)`，并在 `finally` 中恢复原值。这样 id pass 的
投影包含集合与画面一致，同时不改变正常前向渲染；drawn order / 最近优先的逻辑保持不变。

回归：`docs/verify/verify-pick-faint-rings.cjs`（`npm run verify:pick-faint`）把
`test-model.ply` 的 opacity 全部改为 logit -4（峰值 alpha≈0.018，大于 1/255、小于 0.3），
在 Rings + Markers + X-Ray 关下点击 6 个可见高斯点。修复前 6 个点全为 “-1/空”，修复后
6/6 命中；同时校验 `alphaClip` 在 pick 后恢复为 0.3、GPU 路径未降级、无 console error。
WebGPU（unified）与 WebGL2（主线）都通过；颜色回归、环拾取、选区显示、模式菜单、范围条
等套件和 `npm run check` 也通过。
