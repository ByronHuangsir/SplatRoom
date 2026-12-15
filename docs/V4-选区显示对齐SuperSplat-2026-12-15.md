# V4 选区显示对齐 SuperSplat（2026-12-15）

> 目标：SuperSplat 默认选中区域是**整个高斯被选色填充高亮**（默认黄色），而不是只显示选区
> 的整体轮廓/高斯边界。SplatRoom 现在也以这个显示为默认。

## 1. SuperSplat 的默认值

对照 SuperSplat 当前实现与文档：

| 开关 | SuperSplat 默认 | 效果 |
|---|---|---|
| Markers | 关（Off） | 默认不画中心点/环 |
| Tint Selection | 开（On） | 选中的高斯用 selected color 填充（默认黄色） |
| Outline Selection | 关（Off） | 默认不画选区轮廓 |

另外，SuperSplat 当前 `setViewMode` 只切换 Centers/Rings，**不会自动打开 Markers**：
Markers、X-Ray 和中心/环模式是各自独立的开关。Markers 关闭时，选区靠 Tint Selection 的
黄色填充来显示。

## 2. SplatRoom 改动

- `view.outlineSelection` 默认值由 `true` 改为 `false`：
  - `src/app/editor.ts`：`let outlineSelection = false`；
  - `src/core/preferences.ts`：descriptor 的 `getDefault` 返回 `false`。
- 选中显示现在走主着色器的 `selectedClr` 混合路径：未开启轮廓时，选中的高斯整片被
  `selectedClr`（默认黄色）填充；开启轮廓时才使用原来的 silhouette 描边后处理。
- 移除模式切换自动打开 Markers 的行为：
  - `editor.ts` 的 `setCameraMode` 不再 fire `camera.setOverlay(true)`；
  - `mode-toolbar.ts` 点击 Centers/Rings 只切换 `camera.setMode`。
- Markers 开关仍独立控制中心点/环叠加层，默认关闭。要查看每个高斯的中心点或环时手动打开
  Markers；默认不显示它们。
- 这次保持 SplatRoom 现有的单个“轮廓选择”开关：关闭 = 黄色填充，打开 = 轮廓描边。
  SuperSplat 把 Tint Selection 和 Outline Selection 做成两个独立开关；当前默认行为已对齐，
  但两者同时开启的独立组合 SplatRoom 尚未提供。
- X-Ray、Center/Ring 的选择逻辑和 SplatRoom 三轴选区边界控制均未改变。

> 注意：偏好是持久化的。如果此前手动打开过“轮廓选择”，本次升级后仍会保留该值；在设置里
> 关掉“轮廓选择”或执行偏好重置后即可看到默认的黄色填充。

## 3. 验证

新增 `docs/verify/verify-selection-display.cjs`（`npm run verify:selection-display`）：
在全新 profile 中检查默认值，然后导入 `test-model`、`select.all`，统计画布中心区域黄色像素：

| 检查 | WebGPU | WebGL2 |
|---|---|---|
| 默认 Outline Selection 关 | 通过 | 通过 |
| 默认 Markers 关 / mode=centers | 通过 | 通过 |
| 默认选区为填充黄色（`yellowPct > 5%`） | **67.33%** | **68.08%** |
| 打开轮廓后改为描边而非填充 | 67.33% → 11.19% | 68.08% → 10.66% |
| 无 console/page error | 通过 | 通过 |

- `verify-mode-toolbar`（WebGPU/WebGL2 均 **20/20**）：点击 Rings/Centers 不改变 Markers 或
  X-Ray；Markers 点击由关变开、再变关；中心/环/X-Ray 的选择计数和边界控制结果保持之前的值。
- `verify-selection-overlay`：继续显式关闭轮廓后测衬底/染色路径；`verify-gs-view` 因为要检查
  黄色环像素，显式打开 Markers 叠加层。
- `npm run check` / `npx rollup -c` 通过。
