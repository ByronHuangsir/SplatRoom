// 打包产物复核（3.24.15）。
//
// 为什么每次打包都要跑：asar 里必须是**刚改过的那份 dist**。最容易悄悄丢的东西：
//   ① 引擎补丁 3（Patch 3a/3b）：打在 node_modules/playcanvas 源码树，只有 rollup 才会进 dist/index.js。
//   ② 补丁 15（保序深度键，根治顶视排序错）：特征是 `bitcast<u32>`。
//   ③ 自动取景收紧：函数名被 minify 掉，**唯一可靠的痕迹是 URL 逃生门字符串 `autoframe`**。
//
// 3.24.15 的核心改动 = 环模式单击按用户三条规则重写（见 docs/环模式-三条规则-2026-10-22.md）：
//   · 判定返回**有序命中列表**（日志带上命中数 + 深度：`命中 @ t=`）
//   · 擦边容差从 1.25 收紧到 **1.15**（旧的 `<=1.25` 必须消失 —— 全仓库只有这一处用它）
//   · 仍然是全量足迹判定：`ringsFrontIds` 必须继续为 0（3.24.8 的候选限制不能回来）
//
// 另查两项卫生：asar 里只能有一个小 PLY；wasm / 语言包齐全。
//
// usage: node docs/probes/check-asar-32415.cjs [exeOrUnpackedDir]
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
check('版本串 = 3.24.15', /3\.24\.15/.test(idx), (idx.match(/3\.24\.1[0-9]/g) || []).slice(0, 4).join(','));
check('不含上一版版本串 3.24.14', !/3\.24\.14/.test(idx), '');

// ④ 回归：单击落空回退 A/B 双档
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

// ⑨ 回归（3.24.10）：环模式单击三条规则
check('环模式判定日志在位（rings ellipse pick (tier)）', idx.includes('rings ellipse pick ('), '');
check('日志带命中数与深度（命中 @ 深度=）', idx.includes('命中 @ 深度='), '');
check('擦边容差收紧到 1.15（RIM_LIMIT 内联为 <=1.15）', idx.includes('<=1.15'), '');
check('旧的 1.25 容差已消失（全仓库唯一用处）', !idx.includes('<=1.25'), `${countOf('<=1.25')} 处`);
check('候选限制仍不存在（无 ringsFrontIds）', !idx.includes('ringsFrontIds'), `${countOf('ringsFrontIds')} 处`);
check('两档 tier 字面量在（ellipse / rim）', idx.includes('"ellipse"') && idx.includes('"rim"'), '');

// ⑩ 本版（3.24.15）：环模式**框选**的 footprint 档
//    可靠的存活痕迹只有字符串：editor.ts 的日志标记 + worker 协议里的 pick-radius 消息名。
//    （readIdsFootprint / cpuPickRect / preparePickRadius 这些标识符全被 minify 了，不能当判据。）
check('框选日志标记 rect+footprint 在位', idx.includes('rect+footprint'), '');
// 3.24.15 新增：单击排序键改成中心深度 + 排障钩子 + 矩形椭圆复核开关
check('单击日志带深度（命中 @ 深度=）', idx.includes('命中 @ 深度='), '');
check('排障钩子 __RINGS_PICK_DEBUG__ 已移除（重写单击时删除）', !idx.includes('__RINGS_PICK_DEBUG__'), '');
check('椭圆复核开关已删除（覆盖统一为真椭圆，无退路开关）', !idx.includes('__SPLATROOM_RECT_ELLIPSE_FILTER__'), '');
// 3.24.15：单击判定统一为 2D 投影椭圆（射线解算已删）+ hits/rims 合并排序 + 套索 region 铺椭圆
check('单击 rim 档日志仍在（rim 命中可选中）', idx.includes('"rim"'), '');
check('套索 region 判定在位（.contains( 调用）', idx.includes('.contains('), '');
check('排障导出 __LAST_RING_PICKS__ 已移除', !idx.includes('__LAST_RING_PICKS__'), '');
check('worker 协议带 pick-radius 消息（index.js）', idx.includes('pick-radius'), '');
// worker 是独立产物：footprint 逻辑必须也在 selection-worker.js 里，否则框选永远走老路径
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
// 拾取核心必须真的在 worker 产物里：背景 id 的 0xFFFFFFFF 初始填充 + 深度数组的 Infinity
// （rollup 保留十六进制字面量原样，不会转成 4294967295 —— 别按十进制去找）
check('worker 侧逐像素 id 拾取仍在（fill(0xFFFFFFFF) + fill(Infinity)）',
    /fill\(0xffffffff\)/i.test(workerJs) && /fill\(Infinity\)/.test(workerJs), '');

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
