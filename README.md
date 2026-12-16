# SplatRoom

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Version](https://img.shields.io/badge/version-4.0.6-blue.svg)](https://github.com/ByronHuangsir/SplatRoom)
[![PlayCanvas](https://img.shields.io/badge/PlayCanvas-2.24.3-EF2D5E.svg)](https://playcanvas.com/)
[![Electron](https://img.shields.io/badge/Electron-43.4.0-47848F.svg?logo=electron&logoColor=white)](https://www.electronjs.org/)

> 基于 [PlayCanvas SuperSplat](https://github.com/playcanvas/supersplat) 二次开发，专为 3D 高斯泼溅（Gaussian Splatting）摄影后期工作流打造。

SplatRoom 是一个免费开源的 3D 高斯泼溅查看、检查、编辑、调色、动画与发布工具。它既可以在现代浏览器中运行，也可以打包为 Windows 便携桌面应用，无需安装即可使用。

**当前版本：V4.0.6** · [完整功能与更新说明](docs/版本功能特点-v4.0.6-2026-12-17.md) · [版本历史](CHANGELOG.md)

---

## V4 更新亮点

- **V4.0.0**：渲染引擎升级到 **PlayCanvas 2.24.3**（对齐 SuperSplat 3.10.2）；重构 WebGPU unified 与 WGSL 着色器；接入流式 SOG 的引擎 octree LOD；选择与显示语义对齐 SuperSplat（模式条、独立 X-Ray、Tint Selection 等）。
- **V4.0.1**：调色分类默认折叠。
- **V4.0.2**：修复 WebGPU unified 下选中模型时包围盒偏下、没有包住模型的问题。
- **V4.0.3**：修复保存错误被误判为“内存不足”的问题，并在提示中显示原始错误，方便定位真实的保存失败原因。
- **V4.0.4**：新增自动存档与顶部快捷保存按钮；`.ssproj` 补齐 intro/outro 特效与时间线音频；新增外部 `.cube` LUT 导入 / 导出。
- **V4.0.5**：保存分块从 256k 降到 4k，大幅缩短自动存档时的界面卡顿；自动存档改为按工程规模和上次保存耗时自适应等待，不再强制每 15 秒落盘。
- **V4.0.6**：设置面板新增自动存档开关；修复长时间选区导致撤销历史无上限增长、最终拖垮选区与导出的内存问题。

完整详情见 [V4.0.6 自动存档开关与长会话内存修复](docs/版本功能特点-v4.0.6-2026-12-17.md) 与 [CHANGELOG.md](CHANGELOG.md)。

---

## 核心功能

### 1. 非破坏性调色系统

完整的专业级调色工作流：原始 PLY 保持只读，调色参数保存在 `.sscg` 侧车文件中，也随 `.ssproj` 工程保存。

- **基础调整**：色调、色温、饱和度、自然饱和度、亮度、对比度、高光、阴影、白场、黑场、透明度（共 11 个滑块）
- **HSL 逐通道调色**：8 个色区（红 / 橙 / 黄 / 绿 / 青 / 蓝 / 紫 / 品红）× 3 属性（色相 / 饱和度 / 明度）
- **曲线调色**：RGB 主曲线与分通道曲线
- **A/B 对比开关**、**吸管白平衡**、**滑块双击重置**
- **外部 `.cube` LUT**：工程级 1D / 3D LUT，可导入、启用、调整强度、清除与导出；作用于最终画面及图片 / 视频导出，并随工程和自动存档保存
- **导出烘焙**：导出时自动把调色结果写入输出文件
- **侧车文件**：`<文件名>.ply.sscg`，打开 PLY 时自动检测同名侧车
- **分类折叠**：调色分类可折叠，V4.0.1 起默认折叠

### 2. 选择与显示（V4 对齐 SuperSplat）

- **顶部模式条**：中心 / 圆环切换、标记（Markers）开关、X-Ray（射线）独立开关
- **默认显示**：Markers 关；选中高斯使用黄色 Tint Selection 填充；Outline Selection 可独立开启
- **X-Ray 默认开启**（穿透全深度）；关闭后只选可见表面
- **长按选项菜单**：
  - 长按 Center：中心点大小、Splat Colors
  - 长按 Rings：环宽、Splat Colors
  - 长按 Markers：Markers Only、Tint Selection、Outline Selection
- **选择工具**：矩形、套索、多边形、笔刷、球刷、盒选、球选、洪水填充、吸管等
- **三轴选区边界控制**（深度 / 左右 / 上下）继续保留；footprint 模式下用于收窄当前足迹集合
- **GPU id 拾取**：V4 修复了环模式近处淡高斯漏选、拾取后未选中高斯变色等问题

### 3. 编辑、测量与局部形变

- 移动 / 旋转 / 缩放；局部 / 全局坐标系切换
- 删除、隐藏、锁定；显示已删除点并支持右键还原
- 撤销 / 重做、复制 / 剪切 / 粘贴
- **裁剪盒（Crop Box）**：box / cylinder / sphere 三种形态，可在导出时裁掉盒外高斯
- **去浮云**：快速 / 精细模式，基于透明度、体积、隔离半径等判据检测孤立高斯
- **弯曲形变（Bend）**：沿细柄生成控制环与锚点，拖动即可局部弯曲；支持路径文件、撤销 / 重做和导出
- **测量**：距离、周长、面积、比例尺
- **方向**：三点定平面、对齐网格
- **智能聚焦**：按高斯密度计算聚焦区域，而不是简单使用几何中心

### 4. 摄像机、时间线、音频与视频

- **摄像机面板**：轨道 / 飞行模式、航向与俯仰、FOV、惯性滑行、自动旋转与速度
- **相机路径动画**：关键帧、贝塞尔控制柄、弧长重参数化、逐段匀速、画中画（PiP）预览
- **时间线**：相机关键帧轨道、开场 / 散场特效轨道、人声 / 音乐两条音频轨
- **音频**：导入音频文件、人声录制、波形显示、移动 / 裁剪 / 淡入淡出；音频 clips 及其摆放、裁剪、淡入淡出随 `.ssproj` 和自动存档保存
- **视频导出**：MP4 / WebM / MOV / MKV（可用编码器取决于浏览器），会把时间线音频混入视频
- **图片导出**：PNG / JPEG / WebP；支持当前视角、关键帧、旋转台等渲染方式

### 5. 时间线粒子特效

- 开场（intro）与散场（outro）两个独立特效图层，可单独开关、调整区间和缓入 / 缓出
- 内置预设：粒子化（默认）、波纹开场、飘散散场
- 使用每个高斯稳定的随机种子；在 WebGL2 与 WebGPU 两条渲染通路上保持一致
- 可与相机动画配合，制作粒子聚合开场 / 粒子散场结尾
- intro / outro 特效的开关、区间、预设、缓入 / 缓出随工程及自动存档保存

### 6. 大模型与双渲染通路

- **双渲染通路**：WebGPU unified（GPU 同帧排序，默认）与 WebGL2 主线（兼容回退）
- **引擎升级**：PlayCanvas 2.24.3，对齐 SuperSplat 3.10.2 的渲染管线
- **引擎 octree LOD**：流式 SOG 在 WebGPU unified 下由引擎流式加载 LOD；编辑 / 选区 / 导出时自动回退到基础数据
- **大模型链路**：PLY 单遍导入、导入 worker、导入离群点剔除、运行时 LOD 代理、状态位脏区间上传
- 面向亿级高斯场景；实际表现取决于硬件、显存与模型结构

### 7. 导入、导出、工程与发布

- **导入**：PLY（含压缩 PLY）、SPLAT、KSplat、SOG（含流式 LOD）、SPZ、LCC / LCC2、`.ssproj`
- **导出模型**：PLY、压缩 PLY、SPLAT、SOG、SPZ v3 / v4
- **查看器导出**：Viewer HTML 单文件、Viewer ZIP 包
- **工程文件**：`.ssproj` 保存 / 打开，包含场景、相机、视图、视角预设、相机轨 / 时间线、多个 splat、调色参数与曲线、intro/outro 特效、音频 clips 与外部 LUT
- **快速保存**：顶部菜单栏最左侧有保存按钮，一键保存当前工程（未绑定工程文件时弹出另存为）
- **自动存档**：可在 **设置 → 自动存档** 开启或关闭；开启时，编辑 / 调色 / 相机关键帧 / 特效 / 音频 / LUT 变化后等待空闲写入，等待时长按工程规模和上次保存耗时自适应，相机拖动/播放/导入导出等忙碌阶段会推迟；已绑定的 `.ssproj` 自动写回，尚未另存过的工程写入本地默认自动存档，下次启动时可恢复或丢弃；关闭后仍可随时手动保存
- **调色侧车**：`.sscg` 保存 / 加载
- **发布**：可发布到 PlayCanvas（需要登录 PlayCanvas 账号）

### 8. 多模型与独立工具

- 多模型编组（Group / Link）：联合旋转、跨模型全局深度排序、合并为新模型
- **对比工具**（`?mode=compare`）：两个模型的并列查看、对齐与属性分析
- **合并工具**（`?mode=merge`）：多模型加载、对齐与合并导出
- **格式工厂**（`?mode=splatfactory`）：批量格式转换

### 9. 桌面端与交互

- Electron 43.4.0 Windows 便携版，无需安装
- 清屏 / 全屏视图、视图立方体、模式条长按菜单
- 调色分类折叠与紧凑面板
- **手柄模式**：Xbox / PlayStation、FPS 漫游 / 无人机遥控、速度档位、FOV、截屏与录制、可重绑按键
- 支持 9 种界面语言

---

## 格式支持

| 方向 | 支持的格式 |
|---|---|
| 导入模型 | PLY、压缩 PLY、SPLAT、KSplat、SOG（单文件与流式 LOD）、SPZ、LCC / LCC2 |
| 导入工程 | `.ssproj` |
| 导入调色 | `.sscg` 侧车文件 |
| 导入 / 导出 LUT | `.cube`（1D / 3D） |
| 导出模型 | PLY、压缩 PLY、SPLAT、SOG、SPZ v3、SPZ v4 |
| 导出查看器 | Viewer HTML、Viewer ZIP |
| 导出图片 | PNG、JPEG、WebP |
| 导出视频 | MP4、WebM、MOV、MKV（编码器取决于浏览器） |
| 工程保存 | `.ssproj`（含特效、音频与工程 LUT） |

---

## 快速开始

### 环境要求

- [Node.js](https://nodejs.org/) >= 20.19.0
- npm >= 10

### 开发模式

```sh
# 1. 克隆仓库
git clone https://github.com/ByronHuangsir/SplatRoom.git
cd SplatRoom

# 2. 安装依赖（postinstall 自动应用 node_modules 补丁）
npm install

# 3. 启动开发服务器（热重载）
npm run develop
```

浏览器打开 `http://localhost:3000`。

### 代码质量检查

```sh
npm run check        # 类型检查 + ESLint + 语言包检查 + 审计
npm run typecheck
npm run lint
npm run lint:locales
npm run audit
```

### 构建

```sh
# 构建生产版本到 dist/
npm run build

# 打包 Windows 桌面版（便携 exe）
npm run dist:win
```

输出文件：`release/SplatRoom-<version>.exe`。

### Electron 桌面版运行

```sh
# 开发模式运行 Electron
npm run electron

# 打包为便携 exe
npm run dist:win
```

### 国内网络加速（可选）

Electron 二进制与打包工具默认从 GitHub 下载，国内网络可能超时：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
```

---

## 使用指南

详细操作步骤请参阅 [用户指南](docs/index.md)。

V4 各专项的设计与验证记录：

- [V4 引擎 octree LOD 接入](docs/V4-引擎octree-LOD接入-2026-12-15.md)
- [V4 模式条与 X-Ray 选择语义](docs/V4-模式条与X-Ray-2026-12-15.md)
- [V4 选区显示对齐 SuperSplat](docs/V4-选区显示对齐SuperSplat-2026-12-15.md)
- [V4 回归验证](docs/V4-回归验证-2026-12-14.md)

---

## 本地化

支持 9 种语言：英语（en）、简体中文（zh-CN）、德语（de）、西班牙语（es）、法语（fr）、日语（ja）、韩语（ko）、巴西葡萄牙语（pt-BR）、俄语（ru）。

### 添加新语言

1. 在 `static/locales/` 添加 `<locale>.json`（与 `en.json` 保持相同 key 集合与顺序）
2. 在 `src/ui/localization.ts` 注册新语言
3. 运行 `npm run lint:locales` 校验 key 一致性

> 若某语言落后于 `en.json`，可用 `node scripts/backfill-locales.mjs <locale>` 以英文原文占位回填缺失 key，再人工翻译。

---

## 技术架构

| 组件 | 技术 |
|---|---|
| 渲染引擎 | PlayCanvas 2.24.3（安装期打补丁） |
| UI 框架 | @playcanvas/pcui 6.1.4 |
| 导入 / 导出 | @playcanvas/splat-transform 3.4.x |
| 构建工具 | Rollup |
| 桌面打包 | Electron 43.4.0 + electron-builder 26.15.3 |
| 语言 | TypeScript 6.0.3 |
| 国际化 | i18next |
| 许可 | MIT |

### 项目结构

- `src/app/` — 导入 / 导出、工程文档、编辑与渲染入口
- `src/splat/` — Splat 数据、状态、序列化、unified 材质
- `src/shaders/` — WebGL2 / WebGPU / unified 着色器
- `src/scene/` — 场景、拾取、裁剪盒与元素管理
- `src/timeline/`、`src/audio/`、`src/effects/` — 时间线、音频与粒子特效
- `src/camera/`、`src/animation/` — 相机、轨迹与动画
- `src/lod/` — 运行时 LOD 与引擎 octree 接入
- `src/tools/` — 选择、裁剪、测量、弯曲等工具
- `src/compare/`、`src/merge/`、`src/splatfactory/` — 独立工具
- `src/gamepad/` — 手柄支持
- `src/io/` — 浏览器文件系统、读写器与 Blob 写出
- `src/workers/` — 导入、选择、表面处理等 Worker
- `src/ui/` — 界面组件与样式
- `scripts/apply-patches.js` — 安装期应用 PlayCanvas 补丁
- `docs/` — 开发记录、用户指南、验证脚本与专项文档

---

## 已知边界与说明

- **引擎 octree LOD 有使用范围**：只服务 WebGPU unified 下的未编辑、无选区、流式 SOG 原始模型；选区、编辑或导出时会自动切回基础数据或 V3 代理层。WebGL2 使用 SplatRoom 自己的 LOD 代理层。
- **部分实验工具入口隐藏**：修补（Heal）、地面 / 水域平整、表面平整三个 UI 入口在 V4.0.0 起隐藏；实现仍保留在代码库中。
- **外部 LUT 是工程级最终画面调色层**：`.cube` LUT 会作用于视口画面以及图片 / 视频导出，但不会改写或烘焙进 PLY / SPLAT / SOG / SPZ 等模型数据导出，也不会替代每个 splat 自身的调色参数；需要把当前画面固化到模型数据时，请先输出成片或另存工程。
- **默认自动存档位置**：未保存工程的默认自动存档保存在浏览器 / Electron 的私有文件系统（OPFS），不是可直接在资源管理器中打开的 `.ssproj` 文件；需要交付或长期保存时请点击保存 / 另存为。
- **自动存档节奏不是固定周期**：基础空闲等待按工程规模从 2 秒到 60 秒分级，并在每次保存后至少等待“上次保存耗时 × 2”（上限 120 秒）；不再在连续操作中强制每 15 秒写盘。保存仍然是完整工程重写，大工程每次保存仍需数秒到数十秒，低配机器可能更久。
- **选区撤销有内存上限**：独立的选区撤销步骤最多保留约 64 MB 的掩码数据，超出后丢弃最旧的选区步骤；最近的选区撤销与所有真实数据编辑的撤销/重做不受影响。
- **关闭自动存档不会删除旧恢复文件**：已有的默认恢复快照仍会在下次启动时提供恢复或丢弃。
- **大模型 / 大文件导出受浏览器内存限制**：超大 PLY 或工程文件保存仍需要足够的浏览器可用内存；V4.0.3 已修复错误提示误判，并会显示真实错误。
- **视频编码能力取决于浏览器**：容器、编码器与最大分辨率由浏览器和硬件环境决定。

---

## 版本历史

- 完整历史见 [CHANGELOG.md](CHANGELOG.md)
- 当前版本说明见 [V4.0.6 自动存档开关与长会话内存修复](docs/版本功能特点-v4.0.6-2026-12-17.md)
- 长会话选区历史根因与压力测试见 [长会话内存与选区历史根因](docs/长会话内存与选区历史-根因-2026-12-17.md)
- 自动存档性能测量与低配推算见 [自动存档性能评估](docs/自动存档性能评估-2026-12-16.md)

---

## 贡献

欢迎提交 Issue 和 Pull Request！请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 许可证

MIT License — 详见 [LICENSE](LICENSE)

原始项目 Copyright (c) 2011-2026 PlayCanvas Ltd.

---

## 致谢

- [PlayCanvas](https://playcanvas.com/) — 原始 SuperSplat 项目
- [PlayCanvas Engine](https://github.com/playcanvas/engine) — WebGL / WebGPU 渲染引擎
- [PCUI](https://github.com/playcanvas/pcui) — UI 组件库
- 所有为开源社区贡献的开发者

---

## 相关链接

- [SplatRoom GitHub](https://github.com/ByronHuangsir/SplatRoom)
- [原始 SuperSplat](https://github.com/playcanvas/supersplat)
- [PlayCanvas 官网](https://playcanvas.com/)
- [Gaussian Splatting 论文](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)
