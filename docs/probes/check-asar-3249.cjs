// 打包产物复核（3.24.9）。
//
// 为什么每次打包都要跑：asar 里必须是**刚改过的那份 dist**。最容易悄悄丢的东西：
//   ① 引擎补丁 3（Patch 3a/3b）：打在 node_modules/playcanvas 源码树，只有 rollup 才会进 dist/index.js。
//      少了它，unified 通路的选中高亮会错位 + 闪烁。
//   ② 补丁 15（保序深度键，根治顶视排序错）：特征是 `bitcast<u32>`。
//   ③ 自动取景收紧：函数名会被 minify 掉，**唯一可靠的痕迹是 URL 逃生门字符串 `autoframe`**。
//
// 3.24.9 的核心改动 = **环模式单击去掉"前表面候选"限制，回到全量足迹判定**：
//   · `ringsFrontIds` 必须消失（旧实现痕迹）
//   · 两档 tier `ellipse` / `rim` 都在；`global` 档已删
//   · 环沿容差 `<=1.25`（RIM_LIMIT 已被内联）
//
// 另查两项卫生：asar 里只能有一个小 PLY（大夹具会撑爆 exe，且有 4.2GB 单文件上限）；wasm / 语言包齐全。
//
// usage: node docs/probes/check-asar-3249.cjs [exeOrUnpackedDir]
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
check('版本串 = 3.24.9', /3\.24\.9/.test(idx), (idx.match(/3\.2[456789]\.\d+/g) || []).slice(0, 4).join(','));
check('不含上一版版本串 3.24.8', !/3\.24\.8/.test(idx), '');

// ④ 回归：单击落空回退 A/B 双档（globalThis 开关字符串存活）
check('B-lite 单击回退在位（POINT_FALLBACK/PICK_RADIUS 逃生门）', idx.includes('__SPLATROOM_POINT_FALLBACK__') && idx.includes('__SPLATROOM_POINT_PICK_RADIUS__'), '');
// ⑤ 回归：网格线宽屏幕像素封顶（GLSL 模板串内的变量名存活）
check('网格线宽 2px 封顶在位（uvDerivBase）', idx.includes('uvDerivBase'), '');
// ⑥ 回归：环模式射线-椭球精确命中（日志串是最可靠的存活痕迹）
check('环模式椭圆命中在位（rings ellipse pick 日志串）', idx.includes('rings ellipse pick'), '');
// ⑦ 回归：范围滑块复位不再重切已提交选区
check('范围重置 epoch 作废在位（selection.resetRange 监听）', idx.includes('selection.resetRange'), '');
// ⑧ 回归：范围滑块拖动不被外部回写打断
check('滑块拖动修复在位（lostpointercapture 监听）', idx.includes('lostpointercapture'), '');
// ⑨ 回归：摄像机面板数值框 46px 下限
check('面板数值框宽度修复在位（speed-slider > numeric-input）',
    idx.includes('camera-panel-speed-slider') && /46px/.test(idx), '');
// ⑩ 回归：交互期降级门槛 1.8
check('降级门槛 1.8 在位（movingEngageFactor）', /movingEngageFactor=1\.8|movingEngageFactor = 1\.8/.test(idx), '');
// ⑪ 回归：飞行速度上限 100
check('飞行速度 0-100 在位（max: 100）', /max:100/.test(idx), '');
// ⑫ 回归：手势收尾纪律
check('选框异常兜底在位（rect selection failed 日志串）', idx.includes('rect selection failed'), '');
check('按键已松开自愈分支在位（三处 buttons===0）',
    (idx.match(/"mouse"===\w+\.pointerType&&0===\w+\.buttons/g) || []).length >= 3,
    String((idx.match(/"mouse"===\w+\.pointerType&&0===\w+\.buttons/g) || []).length));
check('lostpointercapture 三处覆盖（>=11 处含引擎）', countOf('lostpointercapture') >= 11,
    String(countOf('lostpointercapture')));

// ⑬ 回归（3.24.7）：选区推杆归位 + 外扩可见 —— **样式改了，必须查 CSS 而不是 index.js**
check('外扩段样式在位（.select-range-wing / .visible）',
    css.includes('.select-range-wing') && css.includes('.select-range-wing.visible'), '');
check('小舌长度变量在位（var(--wing-len, 3px)）', css.includes('var(--wing-len, 3px)'), '');
const lowRule = css.slice(css.indexOf('.select-range-block-low.expanded::after'));
const highRule = css.slice(css.indexOf('.select-range-block-high.expanded::after'));
check('小舌挂在朝外那一侧（low→left / high→right）',
    lowRule.slice(0, 90).includes('left: -5px') && highRule.slice(0, 90).includes('right: -5px'),
    `${lowRule.slice(0, 70).replace(/\n/g, ' ')} | ${highRule.slice(0, 70).replace(/\n/g, ' ')}`);
check('render 写入小舌长度（--wing-len setProperty）',
    idx.includes('--wing-len') && idx.includes('select-range-wing'), '');
check('摄像机面板数值框宽度（CSS 里查，补强旧检查）',
    css.includes('.camera-panel-speed-slider') && css.includes('46px'), '');

// ⑭ 本版（3.24.9）：环模式单击回到**全量足迹判定**
check('环模式全量足迹判定在位（rings ellipse pick 日志串）', idx.includes('rings ellipse pick ('), '');
check('前表面候选限制已移除（无 ringsFrontIds）', !idx.includes('ringsFrontIds'),
    `${countOf('ringsFrontIds')} 处`);
check('两档 tier 字面量在（ellipse / rim）',
    idx.includes('"ellipse"') && idx.includes('"rim"'), '');
check('已删的 global 档不再出现（tier 三档→两档）', !idx.includes('"global"'), '');
check('环沿容差 1.25 在位（RIM_LIMIT 内联为 <=1.25）', idx.includes('<=1.25'), '');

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
