// 打包产物复核（3.24.21）。
//
// 为什么每次打包都要跑：asar 里必须是**刚改过的那份 dist**。最容易悄悄丢的东西：
//   ① 引擎补丁 3（Patch 3a/3b）：打在 node_modules/playcanvas 源码树，只有 rollup 才会进 dist/index.js。
//   ② 补丁 15（保序深度键，根治顶视排序错）：特征是 `bitcast<u32>`。
//   ③ 自动取景收紧：函数名被 minify 掉，**唯一可靠的痕迹是 URL 逃生门字符串 `autoframe`**。
//
// 3.24.21 的核心改动 = **前表面深度**（2026-10-26 用户四条需求定稿）：
//   排序/遮挡判定从"高斯中心深度"改成"该像素处的**前表面视深度**"（射线 × 2√2σ 椭球面求交，
//   见 src/splat/splat-front-depth.ts）。中心深度 ≠ 眼睛看到的前表面 ⇒ "点上面选中下面"。
//   形状统一 2√2σ（= 渲染环口径）⇒ 命中与深度同源。
//   存活痕迹：① 二次方程小根 `(-B - sq) / (2 * A)`（全仓库唯一）
//            ② 马氏距离² = 8 的形状常量（三轴平方和 - 8，全仓库唯一）
//   另修：worldTransform 列主序 ⇒ 左上 3×3 按行主序取（取 data[0..8] 会行列搞反）。
//
// 3.24.20 的核心改动 = 修复"实体旋转被忽略"（用户真实模型绕 X 转 90° 后"空白框选选中远处高斯"）：
//   3.24.19 把拾取椭圆换成引擎 raster 雅可比法（computeSplatEllipse2D）时，传给它的 view 矩阵是
//   **世界系 viewMatrix**、而四元数是实体局部旋转 ⇒ 实体旋转（model transform）被完全忽略，细长
//   雾高斯椭圆朝向/形状全错。修复：picker.ts（框选）与 editor.ts（单击）都先算
//   **modelView = view × world（列主序）**、中心改传实体局部坐标。判定几何 = 渲染几何。
//   存活痕迹：`new Array(16).fill(0)` 出现 **3 次**（picker 的 viewProjection + picker 的 modelView +
//   editor 的 modelView；修复前只有 1 次）。TS 注释会被 minify 剥掉，不能按注释找。
//
// 另查两项卫生：asar 里只能有一个小 PLY；wasm / 语言包齐全。
//
// usage: node docs/probes/check-asar-32421.cjs [exeOrUnpackedDir]
const fs = require('fs');
const path = require('path');
const asar = require(path.join(__dirname, '..', '..', 'node_modules', '@electron', 'asar'));

const target = process.argv[2] || path.join(__dirname, '..', '..', 'release', 'win-unpacked');
const asarPath = fs.statSync(target).isDirectory() ? path.join(target, 'resources', 'app.asar') : target;

const entries = asar.listPackage(asarPath);
const plies = entries.filter(e => e.toLowerCase().endsWith('.ply'));
const rawIndex = entries.find(e => /^[\\/]dist[\\/]index\.js$/.test(e));
const rawCss = entries.find(e => /^[\\/]dist[\\/]index\.css$/.test(e));
const readEntry = (name) => {
    // ⚠️ listPackage 返回 "\dist\index.js" 这种带前导反斜杠的形式，extractFile 在某些版本不认 —— 逐个变体试。
    const variants = [name, name.replace(/^[\\/]+/, ''), name.replace(/\\/g, '/'), name.replace(/^[\\/]+/, '').replace(/\\/g, '/')];
    for (const v of variants) {
        try { return { data: asar.extractFile(asarPath, v), via: v }; } catch (e) { /* 下一个变体 */ }
    }
    return null;
};
const idxRead = readEntry(rawIndex);
const idx = idxRead ? idxRead.data.toString('utf8') : '';
const cssRead = rawCss ? readEntry(rawCss) : null;
const css = cssRead ? cssRead.data.toString('utf8') : '';
const wasm = entries.filter(e => e.toLowerCase().endsWith('.wasm'));
const locales = entries.filter(e => /locales[\\/]zh-CN\.json$/.test(e));
const countOf = (s) => (idx.match(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;

const checks = [];
const check = (name, pass, detail) => checks.push({ name, pass, detail });

check('asar 可读', true, `${entries.length} 条目`);
check('dist/index.js 存在', !!idxRead, idxRead ? idxRead.via : 'missing');
check('dist/index.css 存在', !!cssRead, cssRead ? cssRead.via : 'missing');

// ① 引擎补丁 3
check('着色器读行号（我们的 unified 顶点）', countOf('projCache[base + 8u]') >= 2, `${countOf('projCache[base + 8u]')} 处`);
check('引擎投影器写行号（Patch 3a）', idx.includes('projCache[base + 8u] = projected.splatId'), '');

// ② 补丁 15（保序深度键）
check('保序深度键在位（bitcast<u32>）', countOf('bitcast<u32>') >= 40, `${countOf('bitcast<u32>')} 处`);

// ③ 自动取景收紧（函数名被 minify，只有 URL 逃生门字符串存活）
check('自动取景收紧在位（URL 逃生门 autoframe）', idx.includes('autoframe'), '');

// 版本
check('版本串 = 3.24.21', /3\.24\.21/.test(idx), (idx.match(/3\.24\.[0-9]+/g) || []).slice(0, 4).join(','));
check('不含上一版版本串 3.24.20', !/3\.24\.20/.test(idx), '');

// ④ 回归：单击落空回退 A/B 双档（非环模式）
check('B-lite 单击回退在位（POINT_FALLBACK/PICK_RADIUS 逃生门）', idx.includes('__SPLATROOM_POINT_FALLBACK__') && idx.includes('__SPLATROOM_POINT_PICK_RADIUS__'), '');
// ⑤ 回归：网格线宽屏幕像素封顶
check('网格线宽 2px 封顶在位（uvDerivBase）', idx.includes('uvDerivBase'), '');
// ⑥ 回归：范围滑块复位 / 拖动 / 手势兜底
check('范围重置 epoch 作废在位（selection.resetRange 监听）', idx.includes('selection.resetRange'), '');
check('滑块拖动修复在位（lostpointercapture 监听）', idx.includes('lostpointercapture'), '');
check('lostpointercapture 覆盖（>=11 处含引擎）', countOf('lostpointercapture') >= 11, String(countOf('lostpointercapture')));
check('选框异常兜底在位（rect selection failed 日志串）', idx.includes('rect selection failed'), '');
check('按键已松开自愈分支在位（三处 buttons===0）',
    (idx.match(/"mouse"===\w+\.pointerType&&0===\w+\.buttons/g) || []).length >= 3,
    String((idx.match(/"mouse"===\w+\.pointerType&&0===\w+\.buttons/g) || []).length));
// ⑦ 回归：降级门槛 / 飞行速度 / 面板
check('降级门槛 1.8 在位（movingEngageFactor）', /movingEngageFactor=1\.8|movingEngageFactor = 1\.8/.test(idx), '');
check('飞行速度 0-100 在位（max: 100）', /max:100/.test(idx), '');
check('面板数值框宽度修复在位（speed-slider）', idx.includes('camera-panel-speed-slider'), '');
// ⑧ 回归：选区推杆样式（**改了 scss 必须查 CSS**）
check('外扩段样式在位（.select-range-wing / .visible）',
    css.includes('.select-range-wing') && css.includes('.select-range-wing.visible'), '');
check('小舌长度变量在位（var(--wing-len, 3px)）', css.includes('var(--wing-len, 3px)'), '');
const lowRule = css.slice(css.indexOf('.select-range-block-low.expanded::after'));
const highRule = css.slice(css.indexOf('.select-range-block-high.expanded::after'));
check('小舌挂在朝外那一侧（low→left / high→right）',
    lowRule.slice(0, 90).includes('left: -5px') && highRule.slice(0, 90).includes('right: -5px'),
    `${lowRule.slice(0, 60).replace(/\n/g, ' ')} | ${highRule.slice(0, 60).replace(/\n/g, ' ')}`);
check('摄像机面板数值框宽度（CSS 里查）', css.includes('.camera-panel-speed-slider') && css.includes('46px'), '');

// ⑨ 回归：环模式单击判定（日志 + 容差收紧）
check('环模式判定日志在位（rings ellipse pick）', idx.includes('rings ellipse pick ('), '');
check('日志带命中数与深度（命中 @ 深度=）', idx.includes('命中 @ 深度='), '');
check('旧的 1.15 容差已消失', !idx.includes('<=1.15'), '');
check('旧的 1.25 容差已消失（全仓库唯一用处）', !idx.includes('<=1.25'), `${countOf('<=1.25')} 处`);
check('候选限制仍不存在（无 ringsFrontIds）', !idx.includes('ringsFrontIds'), `${countOf('ringsFrontIds')} 处`);
check('rim 档已删除（tier 字面量不再有 rim）', !idx.includes('"rim"'), '');

// ⑩ 回归：框选 footprint 档 + 单击统一 2D 投影椭圆
check('框选日志标记 rect+footprint 在位', idx.includes('rect+footprint'), '');
check('排障钩子 __RINGS_PICK_DEBUG__ 已移除', !idx.includes('__RINGS_PICK_DEBUG__'), '');
check('椭圆复核开关已删除（覆盖统一为真椭圆）', !idx.includes('__SPLATROOM_RECT_ELLIPSE_FILTER__'), '');
check('套索 region 判定在位（.contains( 调用）', idx.includes('.contains('), '');
check('排障导出 __LAST_RING_PICKS__ 已移除', !idx.includes('__LAST_RING_PICKS__'), '');
check('worker 协议带 pick-radius 消息（index.js）', idx.includes('pick-radius'), '');
// worker 是独立产物：footprint 逻辑必须也在 selection-worker.js 里
const workerJs = (() => {
    const raw = entries.find(e => /^[\\/]dist[\\/]selection-worker\.js$/.test(e));
    if (!raw) {
        return '';
    }
    const r = readEntry(raw);
    return r ? r.data.toString('utf8') : '';
})();
check('dist/selection-worker.js 存在', workerJs.length > 0, String(workerJs.length));
check('worker 侧 pick-radius 处理在位（>=2 处字符串）',
    (workerJs.match(/pick-radius/g) || []).length >= 2, String((workerJs.match(/pick-radius/g) || []).length));
check('worker 侧逐像素 id 拾取仍在（fill(0xFFFFFFFF) + fill(Infinity)）',
    /fill\(0xffffffff\)/i.test(workerJs) && /fill\(Infinity\)/.test(workerJs), '');

// ⑪ 回归：纯几何前表面 + 雾显示环 + 雅可比法椭圆几何
check('雾显示环：环带固定亮度注释（shader 固定 0.6 不淡出）', idx.includes('环带固定亮度'), '');
check('雾显示环：雾也要显示环（环模式所有 splat 显示环）', idx.includes('雾也要显示环'), '');
check('拾取 tier 统一 ellipse（纯几何前表面，无 core/ring 分档）', idx.includes('"ellipse"'), '');
check('alpha 语义已删（Math.exp(-4) 常数消失）', !idx.includes('Math.exp(-4)'), '');
check('半轴钳 1024 在位（对齐引擎 initCornerCov）', idx.includes('1024'), '');
check('雅可比法 + minContribution 在位（2π 字面量 6.283185）', idx.includes('6.283185'), '');

// ⑫ 本版（3.24.20）：实体旋转纳入拾取（modelView = view × world）
//    `new Array(16).fill(0)`：picker 的 viewProjection + picker 的 modelView + editor 的 modelView = 3 处
//    （3.24.19 只有 viewProjection 1 处；TS 注释被 minify 剥掉，只能数这个压缩后仍保留的结构）
check('modelView 实体旋转修复在位（Array(16).fill(0) >= 3）', countOf('Array(16).fill(0)') >= 3, `${countOf('Array(16).fill(0)')} 处`);

// ⑬ 本版（3.24.21）：前表面深度（2026-10-26 用户四条需求）
//    函数名被 minify，只能靠压缩后仍保留的数学指纹：
//    ① 二次方程小根 `(-B - sq) / (2 * A)`（射线与椭球面求交）
//    ② 马氏距离² = 8 的形状常量（三轴平方和 - 8）⇒ 命中与深度同源（2√2σ = 渲染环口径）
const frontRoot = (idx.match(/\(-[^)]+-\s*[A-Za-z_$][\w$]*\)\s*\/\s*\(2\s*\*\s*[A-Za-z_$][\w$]*\)/g) || []).length;
const mah8 = (idx.match(/\*\s*[A-Za-z_$][\w$]*\s*\+\s*[A-Za-z_$][\w$]*\s*\*\s*[A-Za-z_$][\w$]*\s*\+\s*[A-Za-z_$][\w$]*\s*\*\s*[A-Za-z_$][\w$]*\s*-\s*8/g) || []).length;
check('前表面深度：射线-椭球求交的小根公式在位（>=1 处）', frontRoot >= 1, `${frontRoot} 处`);
check('前表面深度：2√2σ 形状常量（马氏距离²=8）在位（>=1 处）', mah8 >= 1, `${mah8} 处`);

// 卫生
check('唯一 PLY = test-model.ply', plies.length === 1 && /test-model\.ply$/.test(plies[0] || ''), plies.join(' | ') || 'none');
const big = plies.filter(p => {
    try { return asar.extractFile(asarPath, p).length > 50 * 1024 * 1024; } catch (e) { return false; }
});
check('无大 PLY（>50MB）', big.length === 0, big.join(' | ') || 'none');
check('wasm 数量 >= 8', wasm.length >= 8, String(wasm.length));
check('zh-CN 语言包在（>=1 份）', locales.length >= 1, locales.join(' | ') || 'none');

console.log(JSON.stringify({
    asar: asarPath,
    asarMB: +(fs.statSync(asarPath).size / 1048576).toFixed(1),
    checks,
    failed: checks.filter(c => !c.pass).length
}, null, 1));
process.exit(checks.some(c => !c.pass) ? 1 : 0);
