// SplatRoom post-install patch script
// Automatically applies custom patches after `npm install`
// Cross-platform (Windows/macOS/Linux)
//
// ⚠️ 目标版本：**playcanvas 2.24.3**（V4 升级，2026-12-14）。
//    - 2.21.3 的补丁集保留在 commit `c27bf64` / `33b7fe5`，引擎树备份在
//      `_tmp/engine-backup-2.21.3-patched/`（回滚用）。
//    - 2.24.3 的体检结论（`docs/上游对齐-SuperSplat3.10.2与playcanvas2.24.3-2026-12-14.md`）：
//      · Patch 15 **退役**：上游已用 `logSortKey` 做满精度单调深度键（近=大键，与我们同向）
//      · Patch 13 **删除**：本来就被 15 覆盖的死代码
//      · Patch 3b 的 `constants.js` 分支**作废**：2.22+ 该文件不再导出 `CACHE_STRIDE`
//      · Patch 7/14/16 需**重锚**（`pickMode` → `isPicking`、`computeDistanceRange` 改解构赋值）
//      · 引擎新增 `stochastic` 模式（运动帧不排序）⇒ 复用条件必须避开它，见 Patch 7/16 注释

const fs = require('fs');
const path = require('path');

console.log('[SplatRoom] Applying patches...');

// 引擎版本自检：本脚本的锚点只对 2.24.x 成立（2.21.x 请用历史提交里的脚本）
try {
    const pcVersion = JSON.parse(fs.readFileSync(path.join('node_modules', 'playcanvas', 'package.json'), 'utf8')).version;
    console.log('[SplatRoom] playcanvas = ' + pcVersion);
    if (!/^2\.24\./.test(pcVersion)) {
        console.log('[WARN] Patch set is anchored to playcanvas 2.24.x; current is ' + pcVersion +
            ' - several patches will be SKIPped. Use commit c27bf64 (2.21.3) for the old set.');
    }
} catch (e) {
    console.log('[WARN] cannot read playcanvas version: ' + e.message);
}

// Patch 1: splat-transform MAX_STRIPE_BYTES (8MB -> 128MB)
//
// ⚠️ 2026-10-15：上游已移除 `MAX_STRIPE_BYTES`（改用了别的分块策略），本补丁实际是 no-op，
// 每次 postinstall 都会打 WARN 噪音。保留代码只为记录历史意图；命中"值不匹配"分支时
// 改打 INFO，避免被误读成"补丁失败"。若确认上游不再需要该限制，可直接删掉整段。
const targetPath = path.join('node_modules', '@playcanvas', 'splat-transform', 'dist', 'index.mjs');
const patchPath = path.join('patches', 'splat-transform-index.mjs');

if (fs.existsSync(targetPath)) {
    const content = fs.readFileSync(targetPath, 'utf8');
    if (content.includes('MAX_STRIPE_BYTES = 128 * 1024 * 1024')) {
        console.log('[OK] Patch 1 already applied: MAX_STRIPE_BYTES = 128MB');
    } else if (content.includes('MAX_STRIPE_BYTES = 8 * 1024 * 1024')) {
        if (fs.existsSync(patchPath)) {
            fs.copyFileSync(patchPath, targetPath);
            console.log('[APPLIED] Patch 1: MAX_STRIPE_BYTES 8MB -> 128MB (file copied)');
        } else {
            // Fallback: sed-style replacement
            const patched = content.replace(
                /MAX_STRIPE_BYTES = 8 \* 1024 \* 1024/,
                'MAX_STRIPE_BYTES = 128 * 1024 * 1024'
            );
            fs.writeFileSync(targetPath, patched);
            console.log('[APPLIED] Patch 1: MAX_STRIPE_BYTES 8MB -> 128MB (inline edit)');
        }
    } else {
        console.log('[INFO] Patch 1: MAX_STRIPE_BYTES no longer present upstream - no-op (see comment above)');
    }
} else {
    console.log('[SKIP] Patch 1: ' + targetPath + ' not found');
}

// Patch 2: eslint-plugin-import order.js — ESLint 10 移除了
// sourceCode.getTokenOrCommentBefore / getTokenOrCommentAfter API，导致
// `npm run lint` 崩溃（TypeError: sourceCode.getTokenOrCommentBefore is not
// a function）。替换为官方推荐的 getTokenBefore/After(node, { includeComments: true })。
const importOrderPath = path.join('node_modules', '@playcanvas', 'eslint-config', 'node_modules', 'eslint-plugin-import', 'lib', 'rules', 'order.js');

if (fs.existsSync(importOrderPath)) {
    const content = fs.readFileSync(importOrderPath, 'utf8');
    if (!content.includes('getTokenOrComment')) {
        console.log('[OK] Patch 2 already applied: eslint-plugin-import uses ESLint-10 compatible API');
    } else {
        const patched = content
            .replace(/sourceCode\.getTokenOrCommentAfter\(([^)]*)\)/g, 'sourceCode.getTokenAfter($1, { includeComments: true })')
            .replace(/sourceCode\.getTokenOrCommentBefore\(([^)]*)\)/g, 'sourceCode.getTokenBefore($1, { includeComments: true })');
        if (patched === content) {
            console.log('[WARN] Patch 2: unexpected call pattern, skipping');
        } else {
            fs.writeFileSync(importOrderPath, patched);
            console.log('[APPLIED] Patch 2: eslint-plugin-import order.js ESLint-10 API compat');
        }
    }
} else {
    console.log('[SKIP] Patch 2: ' + importOrderPath + ' not found');
}

// Patch 3（**正确性补丁**，2026-10-02）：playcanvas GSplat unified 投影器写回「真实源行号」
//
// ⚠️ 目标文件必须是 **build/playcanvas/src 源码树**，不是预打包的 build/playcanvas.mjs！
//    package.json 的 exports 把 ESM 入口指到 ./build/playcanvas/src/index.js，rollup 打的就是这棵树。
//    （第一次打错在 .mjs 上：运行时材质 define 仍是 8、补丁完全没进 bundle，白改一轮。）
//
// 症状：unified 通路里选中的地方不亮、别处乱闪；逐 splat 拾取拾到错的高斯。
// 根因：unified 顶点着色器只能拿到 cacheIdx = sortedIndices[order]，它是**排序槽位**
//       （投影器用 localDst = atomicAdd(&wgCount, 1u) 每帧重新分配），
//       而 app 的状态贴图（选中/锁定/删除）是按**源行号**索引的 ——
//       拿槽位当行号查状态 ⇒ 每帧给每个高斯贴一个**随机**状态。
//       （实测：框选左半边，新增黄像素却铺满全屏、质心在 0.59、只有 27.5% 落在选区内。）
// 修法：1) 投影器把 projected.splatId（源行号）写进缓存备用字 word 8；
//       2) CACHE_STRIDE 8 -> 9（缓存布局必须跟着变，否则会踩到下一个高斯的字）。
// 代价：projCache 内存 +12.5%（20M 高斯约 +80MB）。
// 配套：src/shaders/unified-shaders.ts 用 projCache[base + 8u] 当行号（改了那里就必须有本补丁）。
const rowWrite = 'projCache[base + 8u] = projected.splatId;';
const pcRoot = path.join('node_modules', 'playcanvas', 'build', 'playcanvas', 'src');
const strideFiles = [
    path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-projector-constants.js'),
    path.join(pcRoot, 'scene', 'gsplat-unified', 'constants.js')
];
const chunkFile = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'compute-gsplat-projector.js');

if (fs.existsSync(chunkFile)) {
    let body = fs.readFileSync(chunkFile, 'utf8');
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    // 先清理可能残留的 Patch 3 注释/写入行（手工撤回、部分应用、上游合入都会留下残留；
    // 不清掉的话下面的锚点会因为"#endif 与 sortKeys 之间夹了注释"而失配 —— 踩过一次）。
    const stray = /^\s*\/\/\s*SplatRoom patch 3|^\s*\/\/\s*(Write the true source row id|can index row-addressed data)/;
    const cleaned = body.split(/\r?\n/).filter(l => !stray.test(l)).join(eol);
    if (cleaned !== body) {
        body = cleaned;
        fs.writeFileSync(chunkFile, body);
        console.log('[INFO] Patch 3: removed stale comment/injection lines before re-applying');
    }
    if (body.includes(rowWrite)) {
        console.log('[OK] Patch 3 already applied: splat row id -> projCache word 8, CACHE_STRIDE = 9');
    } else {
        // 锚点：投影器 compute 里那一行 sortKeys 写入（实测全文件唯一）
        const anchorRe = /(\t+)(sortKeys\[dst\] = sortKey;)/;
        const m = body.match(anchorRe);
        if (!m) {
            console.log('[FAIL] Patch 3: projector chunk anchor (sortKeys[dst] = sortKey;) not found - selection highlight will be WRONG');
            process.exitCode = 1;
        } else {
            const indent = m[1];
            const inject = [
                indent + '// SplatRoom patch 3: cacheIdx is a per-frame atomic sort slot, not the splat row.',
                indent + '// Write the true source row id into the spare cache word so the vertex shader',
                indent + '// can index row-addressed data (selection state, pick id) correctly.',
                indent + rowWrite,
                indent + '$2'
            ].join(eol);
            body = body.replace(anchorRe, inject);
            fs.writeFileSync(chunkFile, body);
            console.log('[APPLIED] Patch 3a: projCache word 8 = splat row id (compute-gsplat-projector.js)');
        }
    }
    // 常量：两个文件都要改（同一个缓存布局，必须一致）
    for (const f of strideFiles) {
        if (!fs.existsSync(f)) {
            console.log('[WARN] Patch 3b: ' + f + ' not found');
            continue;
        }
        const c = fs.readFileSync(f, 'utf8');
        // 3b 的诉求只是"stride >= 9"（给行号留一个字）。后续补丁（10a）会把它提到 12，
        // 那时这里若只认 8/9 就会误报 FAIL 并让 postinstall 返回 exit 1（`npm install` 看起来
        // 装失败）—— 2026-10-15 修：按数值判定，>= 9 一律视为已满足。
        const strideMatch = /const CACHE_STRIDE\s*=\s*(\d+)\s*;/.exec(c);
        const stride = strideMatch ? parseInt(strideMatch[1], 10) : null;
        if (stride !== null && stride >= 9) {
            console.log(`[OK] Patch 3b already satisfied: ${path.basename(f)} CACHE_STRIDE = ${stride}` +
                (stride === 9 ? '' : ' (raised by a later patch)'));
        } else if (stride === 8) {
            fs.writeFileSync(f, c.replace(/const CACHE_STRIDE\s*=\s*8\s*;/, 'const CACHE_STRIDE = 9;'));
            console.log('[APPLIED] Patch 3b: ' + path.basename(f) + ' CACHE_STRIDE 8 -> 9');
        } else if (stride === null) {
            // 2.22+：`constants.js` 不再导出 CACHE_STRIDE（只剩 ALPHA_VISIBILITY_THRESHOLD /
            // SPLAT_BUDGET_DEFAULT），"两处常量必须一致"的历史包袱自动消失 ⇒ 无事可做。
            console.log('[OK] Patch 3b: ' + path.basename(f) + ' no longer exports CACHE_STRIDE (2.22+) - nothing to do');
        } else {
            console.log('[FAIL] Patch 3b: ' + path.basename(f) + ' has no usable CACHE_STRIDE - layout mismatch!');
            process.exitCode = 1;
        }
    }
} else {
    console.log('[SKIP] Patch 3: ' + chunkFile + ' not found');
}

// Patch 5（**正确性+性能补丁**，2026-10-02 深夜）：不需要排序时**不要**每帧重排 + 重投影
//
// 症状：薄壁模型（如 Spirula 陶钵）**相机一动不动**时部分区域逐帧闪烁（实测 el=+35 看进钵内
//       3.0~4.3%/帧、最大色差 126~238），而那些区域在 SuperSplat 里被前面的壁挡住看不见。
// 根因：`gsplat-hybrid-renderer.prepareRenderView()` **每帧无条件**调用 `sortAndProjectForCamera()`，
//       而引擎自己的簿记（manager.sortNeeded / world.version / totalActiveSplats）全是"不需要排序"：
//       实测静止时 **49.75 次排序/秒**（≈每帧一次），而 sortNeeded=false、version 恒为 1。
//       每次重排都用 `atomicAdd` **重新分配槽位**，排序键并列（实测可见点里 7.13% 与别人同键）的
//       那些高斯就按新的到达次序重新定名次 —— 薄壁前后壁因此逐帧互换。
// 修法：把 manager 的 sortNeeded 透给 prepareRenderView；为 false 且视口/版本/点数没变时，
//       直接复用上一次的 sortedIndices（此时 projCache 也没被重写，两者始终自洽）。
// 副作用（正面）：静止时省掉每帧的投影+排序 —— 20M 模型上这正是"光标不跟手"的主要开销之一。
const hybridPath = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-hybrid-renderer.js');
const managerPath = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-manager.js');
const srMarker = 'SplatRoom patch 5';

// ⚠️ 默认**关闭**：本补丁确实修好了闪烁（实测 el=+35 看进钵内：49.75 次排序/秒 → 0、
//    逐帧像素变化 3.0~4.3%（maxΔ 126~238）→ **0%，逐位相同**），但会让
//    `verify-selection-overlay` / `verify-edit-grade-crop` / `verify-effects` 三个套件变红
//    （症状：小模型只剩 3.7~4.9% 亮、效果"0 px changed" ⇒ 导入后某些帧该排未排，间接绘制参数陈旧）。
//    已排除是①着色器改动的责任（卸掉本补丁后三个套件立刻恢复 0 失败）。
//    下一步加固方向：复用条件再加"上一次排序用的就是**同一个 worldState 对象**"（身份比较）
//    + 检测到可见点数/间接参数变化时强制重排，然后再跑那三个套件；绿了才把默认值改回来。
//    打开方式：`set SPLATROOM_PATCH5=1` 后再跑 node scripts/apply-patches.js。
const patch5EnabledRaw = process.env.SPLATROOM_PATCH5 === '1';
if (!patch5EnabledRaw) {
    console.log('[SKIP] Patch 5: disabled by default (superseded by patch 7; set SPLATROOM_PATCH5=1 only for A/B)');
} else if (fs.existsSync(hybridPath) && fs.readFileSync(hybridPath, 'utf8').includes('SplatRoom patch 7')) {
    // patch 7 已经改了同样的两处锚点，再打 patch 5 会失配 ⇒ 直接跳过
    console.log('[SKIP] Patch 5: superseded by patch 7 (anchors overlap)');
} else if (fs.existsSync(hybridPath) && fs.existsSync(managerPath)) {
    let hy = fs.readFileSync(hybridPath, 'utf8');
    let mg = fs.readFileSync(managerPath, 'utf8');
    if (hy.includes(srMarker)) {
        console.log('[OK] Patch 5 already applied: reuse the last sort while sortNeeded is false');
    } else {
        // 5a: 签名多一个参数
        const sigFrom = '\tprepareRenderView(world, worldState, params) {';
        const sigTo = '\tprepareRenderView(world, worldState, params, sortNeeded = true) {';
        // 5b: 把无条件排序换成"需要才排"
        const callFrom = [
            '\t\tconst sortedIndices = this.sortAndProjectForCamera(',
            '\t\t\tworld,',
            '\t\t\tworldState,',
            '\t\t\tcameraNode,',
            '\t\t\tviewportWidth,',
            '\t\t\tviewportHeight,',
            '\t\t\tMath.max(ALPHA_VISIBILITY_THRESHOLD, params.alphaClipForward),',
            '\t\t\tfalse,',
            '\t\t\tisStereo,',
            '\t\t\tparams',
            '\t\t);',
            '\t\tif (!sortedIndices) return false;'
        ].join('\n');
        const callTo = [
            '\t\t// ' + srMarker + ': 只有真的需要排序时才重排 + 重投影。',
            '\t\t// 引擎每帧都会调用这里，而 sortAndProjectForCamera 会重新分配原子槽位；槽位次序一变，',
            '\t\t// 并列键（实测可见点的 7.13%）的名次就跟着变 —— 薄壁模型前后壁因此逐帧互换。',
            '\t\t// 复用条件必须**极窄**（第一版只比 version/count，结果导入后某些帧该排未排 ⇒ 间接绘制',
            '\t\t// 参数一直是空的、模型半透明/不出现，三个套件立刻变红；第二版补了"相机位姿逐位相同"，',
            '\t\t// 仍然红 ⇒ 真正的漏洞是：prepareRenderView 拿到的 lastState 比 world.currentVersion',
            '\t\t// **慢一帧**，导入模型的过渡帧里旧 key 仍然匹配，于是复用了"空世界"算出来的次序。',
            '\t\t// 因此复用要求：(a) manager 说不需要排序，(b) 上一次排序确实做过，',
            '\t\t//   (c) **lastState 就是当前版本**（过渡帧一律重排），(d) 版本/点数/视口没变，',
            '\t\t//   (e) 相机位姿逐位相同 —— 位姿一变就照旧排序，不会漏掉任何合法重排。',
            '\t\tconst srPos = cameraNode.getPosition();',
            '\t\tconst srFwd = cameraNode.forward;',
            '\t\tconst srSortKey = viewportWidth + "x" + viewportHeight + "|" + params.alphaClipForward + "|" +',
            '\t\t\t(isStereo ? 1 : 0) + "|" + worldState.version + "|" + worldState.totalActiveSplats + "|" +',
            '\t\t\tsrPos.x + "," + srPos.y + "," + srPos.z + "|" + srFwd.x + "," + srFwd.y + "," + srFwd.z;',
            '\t\tconst srSettled = worldState.version === world.currentVersion;',
            '\t\tlet sortedIndices;',
            '\t\tif (!sortNeeded && srSettled && this._srSortedIndices && worldState.sortedBefore && this._srSortKey === srSortKey) {',
            '\t\t\tsortedIndices = this._srSortedIndices;',
            '\t\t} else {',
            '\t\t\tsortedIndices = this.sortAndProjectForCamera(',
            '\t\t\t\tworld,',
            '\t\t\t\tworldState,',
            '\t\t\t\tcameraNode,',
            '\t\t\t\tviewportWidth,',
            '\t\t\t\tviewportHeight,',
            '\t\t\t\tMath.max(ALPHA_VISIBILITY_THRESHOLD, params.alphaClipForward),',
            '\t\t\t\tfalse,',
            '\t\t\t\tisStereo,',
            '\t\t\t\tparams',
            '\t\t\t);',
            '\t\t\tthis._srSortedIndices = sortedIndices;',
            '\t\t\tthis._srSortKey = srSortKey;',
            '\t\t}',
            '\t\tif (!sortedIndices) return false;'
        ].join('\n');
        const cnt = (s, needle) => s.split(needle).length - 1;
        if (cnt(hy, sigFrom) !== 1 || cnt(hy, callFrom) !== 1) {
            console.log('[FAIL] Patch 5: renderer anchors not unique (sig=' + cnt(hy, sigFrom) + ' call=' + cnt(hy, callFrom) + ') - skipping');
            process.exitCode = 1;
        } else {
            hy = hy.replace(sigFrom, sigTo).replace(callFrom, callTo);
            fs.writeFileSync(hybridPath, hy);
            console.log('[APPLIED] Patch 5a: prepareRenderView reuses the last sort when sortNeeded is false');
        }
        // 5c: manager 把 sortNeeded 透过去
        const mgFrom = '\t\t\t\tthis.renderer.prepareRenderView(this.world, lastState, this._fillRenderViewParams());';
        const mgTo = '\t\t\t\tthis.renderer.prepareRenderView(this.world, lastState, this._fillRenderViewParams(), this.sortNeeded);';
        if (cnt(mg, mgFrom) === 1) {
            fs.writeFileSync(managerPath, mg.replace(mgFrom, mgTo));
            console.log('[APPLIED] Patch 5b: manager passes sortNeeded into prepareRenderView');
        } else if (cnt(mg, 'this.sortNeeded);\n') >= 1 && mg.includes('prepareRenderView(this.world, lastState, this._fillRenderViewParams(), this.sortNeeded)')) {
            console.log('[OK] Patch 5b already applied');
        } else {
            console.log('[FAIL] Patch 5b: manager anchor not found (' + cnt(mg, mgFrom) + ') - the per-frame re-sort stays');
            process.exitCode = 1;
        }
    }
} else {
    console.log('[SKIP] Patch 5: engine files not found');
}

// Patch 6（**正确性补丁**，2026-10-02 深夜第三轮）：给排序键追加**确定性的并列决胜位**
//
// 症状：薄壁模型（Spirula 陶钵）**相机一动不动**时看进钵内的区域逐帧闪烁（实测 el=+35
//       3.0~4.3%/帧、maxΔ 126~238），而那些区域在 SuperSplat 里被前面的壁挡住看不见。
// 根因（已定案，证据见 _tmp/probe-resort-census.cjs / probe-tie-census.cjs）：
//   · 渲染器每帧都会重排 + 重投影（实测静止时 49.75 次/秒，而 manager 自己说 sortNeeded=false）；
//   · 每次重排用 atomicAdd **重新分配槽位**，而可见点里 **7.13% 的排序键并列**；
//   · GPU 基数排序是稳定排序 ⇒ 并列项保持"输入次序"=槽位次序 ⇒ 薄壁前后壁逐帧互换。
// 修法：键整体左移 SR_TIE_BITS 位后再或上源行号低位。**相对次序完全不变**（不会打乱 bin 的先后），
//       只是把并列拆成确定次序 —— 于是"每帧重排"不再改变画面。
// 代价：键上限变成 2^SR_TIE_BITS 倍，必须仍能塞进排序器的位宽。
// ⚠️ 并列只被拆开 2^SR_TIE_BITS 分之一：4 位 ⇒ 约 93.75% 的并列被确定化（残余待实测）。
// 备选路线（已试过、否决）：patch 5 跳过冗余重排虽然把闪烁打到 0，但**间接绘制的槽位是每帧顺序分配的**，
// 跳过排序会让我们的槽位被同一帧里别的 pass 覆盖 ⇒ 模型直接不画（三个套件全红）。见 patch 5 的注释。
// ⚠️ 默认**0 = 不打**（2026-10-02 用户现场："特定角度排序不正常，是碎的"）：
//    任何"改排序键"的做法都不安全 —— 第一种写法（整体左移 8 位）把深度信息推出排序器位宽 ⇒
//    排序彻底混乱；第二种写法（原地替换低 8 位）会把**远距离 bin** 里 `divider × binFrac < 256`
//    的键归并成同一个键 ⇒ 那片区域退化成"槽位次序"⇒ 特定角度看起来是碎的。
//    ⇒ ② 的闪烁改用**不碰键**的补丁 7（"没变化就不重排"）。本补丁保留仅用于 A/B 复现。
const tieBits = parseInt(process.env.SPLATROOM_TIE_BITS || '0', 10);
const tieMarker = 'SplatRoom patch 6';
const projChunk = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'compute-gsplat-projector.js');

if (tieBits > 0 && fs.existsSync(projChunk)) {
    const body = fs.readFileSync(projChunk, 'utf8');
    const keyLine = '\t\tsortKey = u32(binWeights[bin].base + binWeights[bin].divider * binFrac);';
    if (body.includes(tieMarker)) {
        console.log('[OK] Patch 6 already applied: deterministic tie-break in the sort key');
    } else if (body.split(keyLine).length - 1 !== 1) {
        console.log('[FAIL] Patch 6: sortKey anchor not found - ties stay nondeterministic');
        process.exitCode = 1;
    } else {
        const replacement = [
            keyLine,
            '\t\t// ' + tieMarker + ': 追加确定性的并列决胜位（源行号低位）。',
            '\t\t// ⚠️⚠️ 必须是**原地替换低位**，绝不能整体左移！',
            '\t\t// 第一版写成了「整体左移 8 位再或上低位」：键的量级被放大 256 倍，深度信息被推出排序器',
            '\t\t// 实际排序的位宽 ⇒ 名次由低位（源行号）决定 ⇒ 排序彻底混乱、模型显示不正常。',
            '\t\t// （用户 3.23.80 现场复现；我的套件/闪烁探针都测不到，因为"错但确定"的次序同样逐帧稳定、',
            '\t\t//  同样能通过可见性阈值 —— 缺的是"与主线逐像素对照"这类**排序正确性**校验。）',
            '\t\t// 本版：只把键的**低 ' + tieBits + ' 位**换成源行号低位 —— 量级不变、bin 先后不变，',
            '\t\t// 代价是 bin 内深度分辨率下降 2^' + tieBits + ' 分之一（相对 divider≈2^16 可忽略）。',
            '\t\t// ⚠️ 本文件是 JS 模板字符串：注释里绝不能出现反引号（本轮踩过，直接把 bundle 打崩：',
            '\t\t//    ReferenceError: raw is not defined —— 反引号提前闭合了模板）。',
            '\t\tsortKey = (u32(binWeights[bin].base + binWeights[bin].divider * binFrac) & ' + (0xFFFFFFFF - ((1 << tieBits) - 1)) + 'u) | (projected.splatId & ' + ((1 << tieBits) - 1) + 'u);'
        ].join('\n');
        fs.writeFileSync(projChunk, body.replace(keyLine, replacement));
        console.log('[APPLIED] Patch 6: sort key << ' + tieBits + ' + (splatId & ' + ((1 << tieBits) - 1) + ')');
    }
} else {
    console.log('[SKIP] Patch 6: disabled (SPLATROOM_TIE_BITS=0)');
}

// Patch 7（**性能补丁**，2026-10-02 深夜第四轮）：相机与世界都没变时，跳过最贵的"投影 + 排序"两步
//
// 背景：② 定案时实测渲染器**每帧**都会重排 + 重投影（静止时 49.75 次/秒，而 manager 说 sortNeeded=false）。
//       在 20M 模型上这就是"画笔圆圈不跟手"的主因：光标事件延迟 p50 **49.1ms**、120/120 次超 33ms、
//       rAF 间隔 71.5ms（≈14fps）。
// 与 patch 5 的区别（patch 5 的教训）：**间接绘制的槽位是每帧顺序分配的**（`getIndirectDrawSlot` 的
//       `_indirectDrawNextIndex` 每帧清零），跳过分配会让我们的槽位被同一帧里别的 pass 覆盖 ⇒ 模型不画。
//       所以这里**保留**每帧的槽位获取与 `writeIndirectArgs`，只跳过 `projector.dispatch()`（投影 compute）
//       与 `gpuSorter.sortIndirect()`（基数排序）—— 两者都是 O(可见点数) 的重活，且结果在"什么都没变"时
//       与上一帧逐位相同。
// 复用条件（严格）：manager 说不需要排序 + 上一次排序确实做过 + lastState 就是当前版本 +
//       视口/alphaClip/立体/版本/激活点数/相机位姿（逐位）全部没变。任何一项变化都照旧走完整路径。
const perfMarker = 'SplatRoom patch 7';
const reuseMarker = 'SplatRoom patch 7 (reuse)';

// 默认**开启**（`SPLATROOM_PATCH7=0` 可关）：它**不碰排序键**，只是"世界与相机都没变时复用上一次的
// 排序结果"，因此不存在"键被打乱/归并"这类风险；② 的闪烁正是靠它消除（不再重排 ⇒ 并列名次不再抖）。
// 7d（连 compaction 一起跳过的深复用）已移除：实测对 20M 的每帧开销没有改善
//（瓶颈是 GPU 渲染，不是 compute），却多一份风险。
const patch7Enabled = process.env.SPLATROOM_PATCH7 !== '0';

if (!patch7Enabled) {
    console.log('[SKIP] Patch 7: disabled by default (needs an args-only pass; set SPLATROOM_PATCH7=1 for A/B)');
} else if (fs.existsSync(hybridPath) && fs.existsSync(managerPath)) {
    let hy = fs.readFileSync(hybridPath, 'utf8');
    let mg = fs.readFileSync(managerPath, 'utf8');
    if (hy.includes(perfMarker)) {
        console.log('[OK] Patch 7 already applied: skip projector + sort when nothing changed');
    } else {
        // 7a: 签名 + 复用判定（放在 prepareRenderView 里，缓存也在这里更新）
        const sigFrom = '\tprepareRenderView(world, worldState, params) {';
        const sigTo = '\tprepareRenderView(world, worldState, params, sortNeeded = true) {';
        const callFrom = [
            '\t\tconst sortedIndices = this.sortAndProjectForCamera(',
            '\t\t\tworld,',
            '\t\t\tworldState,',
            '\t\t\tcameraNode,',
            '\t\t\tviewportWidth,',
            '\t\t\tviewportHeight,',
            '\t\t\tMath.max(ALPHA_VISIBILITY_THRESHOLD, params.alphaClipForward),',
            '\t\t\tfalse,',
            '\t\t\tisStereo,',
            '\t\t\tparams',
            '\t\t);',
            '\t\tif (!sortedIndices) return false;'
        ].join('\n');
        const callTo = [
            '\t\t// ' + reuseMarker + ': 只有真的变了才重投影 + 重排序（见 scripts/apply-patches.js 的说明）。',
            '\t\tconst srPos = cameraNode.getPosition();',
            '\t\tconst srFwd = cameraNode.forward;',
            '\t\tconst srCam = cameraNode.camera;',
            '\t\t// ⚠️ per-splat 变换（变换面板的 gizmo）也必须进 key：它改的是**纹理**',
            '\t\t// （transformPalette 矩阵 + splatTransform 索引），worldState.version、相机、',
            '\t\t// 视口全都不变 ⇒ 不加这一项就会复用旧投影，work buffer 明明已经按新变换重传，',
            '\t\t// 画面却纹丝不动（这正是"WebGPU 上拖 gizmo 无反应"的最后一层原因，',
            '\t\t// 见 docs/verify-套件排查结论-2026-10-08.md §1 第十二轮）。',
            '\t\t// SplatRoom 侧在变换指纹变化时把这个全局 +1（scene.ts 的',
            '\t\t// ensureUnifiedTransformRefresh），所以它**只在真的改了变换时**才失效复用。',
            '\t\tconst srXform = (globalThis.__SPLATROOM_TRANSFORM_VERSION__ ?? 0);',
            '\t\t// ⚠️ 2.24.3：引擎新增 stochastic 模式（运动帧不排序，投影器 sortKey 直接写 splatId，',
            '\t\t// sortAndProjectForCamera 提前返回 projector.sortKeys）。那种帧的"结果"不是一个排序好的',
            '\t\t// 索引表 ⇒ **不能参与复用**（既不能复用别人，也不能被别人复用）。',
            '\t\tconst srStoch = params.stochastic ? 1 : 0;',
            '\t\tconst srSortKey = viewportWidth + "x" + viewportHeight + "|" + params.alphaClipForward + "|" +',
            '\t\t\t(isStereo ? 1 : 0) + "|" + worldState.version + "|" + worldState.totalActiveSplats + "|" +',
            '\t\t\tsrXform + "|" +',
            '\t\t\tsrPos.x + "," + srPos.y + "," + srPos.z + "|" + srFwd.x + "," + srFwd.y + "," + srFwd.z + "|" +',
            '\t\t\t// ⚠️ 投影相关的一切也必须进 key：fov / near / far / 投影矩阵 / 剔除阈值。',
            '\t\t\t// 只比位姿的话，导入时应用改了 fov（相机没动）就会复用旧投影 ⇒ 模型画到别处',
            '\t\t\t// （实测：套件看的那块区域从 99.3% 彩色掉到 3.7%，而全屏 lit 仍有 28~32%）。',
            '\t\t\tsrCam.fov + "," + srCam.nearClip + "," + srCam.farClip + "|" +',
            '\t\t\t// ⚠️ **不要**把 projectionMatrix 的 16 个元素放进 key：实测它有末位抖动，',
            '\t\t\t// 会让复用几乎每帧都失效（20M 的光标延迟 15.7ms 又退回 45ms）。',
            '\t\t\t// fov/near/far 这三个标量已足够覆盖"导入时改 fov"那类变化。',
            '\t\t\tparams.minPixelSize + "," + params.minContribution + "," + (params.radialSorting ? 1 : 0) + "|" + srStoch;',
            '\t\tconst srReuse = !srStoch && !sortNeeded && !!this._srSortedIndices && !!worldState.sortedBefore &&',
            '\t\t\tworldState.version === world.currentVersion && this._srSortKey === srSortKey &&',
            '\t\t\t// ⚠️ 还要认**缓冲对象身份**：导入/格式变化/容量变化时 world.workBuffer 与',
            '\t\t\t// projector.projCache 会被重建，缓存的次序缓冲属于旧对象 ⇒ 用它绘制就是空的。',
            '\t\t\t// （补丁 7 第一版就是因为缺这一条，导入后模型完全不画、三个套件红。）',
            '\t\t\tthis._srBuffer === world.workBuffer && this._srProjCache === this.projector.projCache;',
            '\t\tconst sortedIndices = this.sortAndProjectForCamera(',
            '\t\t\tworld,',
            '\t\t\tworldState,',
            '\t\t\tcameraNode,',
            '\t\t\tviewportWidth,',
            '\t\t\tviewportHeight,',
            '\t\t\tMath.max(ALPHA_VISIBILITY_THRESHOLD, params.alphaClipForward),',
            '\t\t\tfalse,',
            '\t\t\tisStereo,',
            '\t\t\tparams,',
            '\t\t\tsrReuse',
            '\t\t);',
            '\t\tif (!sortedIndices) return false;',
            '\t\tthis._srSortedIndices = sortedIndices;',
            '\t\tthis._srSortKey = srSortKey;',
            '\t\tthis._srBuffer = world.workBuffer;',
            '\t\tthis._srProjCache = this.projector.projCache;'
        ].join('\n');
        // 7b: sortAndProjectForCamera 多一个参数 + 在重活之前短路
        // ⚠️ 2.24.3 重锚：签名里的 `pickMode` 改名 `isPicking`（另有一个局部 `pickMode`
        //    = isPicking && 有 pcId 流），且 `gpuSorter.sortIndirect()` 之前多了一行
        //    `if (stochastic) return projector.sortKeys;`（stochastic 模式下不排序）。
        const fnFrom = '\tsortAndProjectForCamera(world, worldState, cameraNode, viewportWidth, viewportHeight, alphaClip, isPicking, isStereo, params) {';
        const fnTo = '\tsortAndProjectForCamera(world, worldState, cameraNode, viewportWidth, viewportHeight, alphaClip, isPicking, isStereo, params, srReuse = false) {';
        const skipFrom = [
            '\t\tif (isPicking) {',
            '\t\t\tthis.device.submit();',
            '\t\t}',
            '\t\tif (stochastic) return projector.sortKeys;',
            '\t\treturn gpuSorter.sortIndirect('
        ].join('\n');
        const skipTo = [
            '\t\tif (srReuse) {',
            '\t\t\t// ' + perfMarker + ': 投影与排序的结果与上一帧逐位相同 ⇒ 跳过这两步 O(n) 重活。',
            '\t\t\t// 绘制参数不需要在这里补写：上面那次 projector.writeIndirectArgs(...) 每帧都会跑',
            '\t\t\t// （它读的是 compaction 刚写好的 numSplatsBuffer + sortIndirectInfo），所以本帧的',
            '\t\t\t// indirectDrawSlot 一定拿到了正确的参数 —— 这正是 patch 5 缺的那一步。',
            '\t\t\treturn this._srSortedIndices;',
            '\t\t}',
            '\t\tif (isPicking) {',
            '\t\t\tthis.device.submit();',
            '\t\t}',
            '\t\tif (stochastic) return projector.sortKeys;',
            '\t\treturn gpuSorter.sortIndirect('
        ].join('\n');
        const cnt = (s, n) => s.split(n).length - 1;
        // 7d: **深复用** —— 连 compaction（O(可见点数)，20M 上是每帧的大头）也跳过。
        //     ⚠️ 注入点必须是 `const projector = this.projector;` **之后**：第一版放在
        //     `_ensureGpuPipeline()` 之后、两个 const 之前 ⇒ 每帧 TDZ ReferenceError ⇒
        //     渲染被中断（表现为"又快又稳"，其实是没画东西，四个套件全红）。这是本轮的关键教训。
        //     绘制参数的来源已读清（compute-gsplat-projector-write-indirect-args.js）：
        //       count = renderCounter[0] → instanceCount = ceil(count / INSTANCE_SIZE)
        //       numSplatsBuf[0] = sortElementCountBuf[0] = count
        //     跳过 projector.dispatch() 时 renderCounter 不再被 clear ⇒ 保留上一帧的 count ✓，
        //     所以复用帧的绘制参数依然正确；槽位仍每帧重新获取（patch 5 的教训）。
        // 7d 已移除（见 patch 7 顶部说明）：深复用对 20M 无改善，只增加风险。
        const deepFrom = null;
        const dispatchFrom = '\t\tprojector.dispatch({';
        const dispatchTo = '\t\tif (!srReuse) projector.dispatch({';
        const problems = [];
        if (cnt(hy, sigFrom) !== 1) problems.push('sig=' + cnt(hy, sigFrom));
        if (cnt(hy, callFrom) !== 1) problems.push('call=' + cnt(hy, callFrom));
        if (cnt(hy, fnFrom) !== 1) problems.push('fn=' + cnt(hy, fnFrom));
        if (cnt(hy, skipFrom) !== 1) problems.push('skip=' + cnt(hy, skipFrom));
        if (cnt(hy, dispatchFrom) !== 1) problems.push('dispatch=' + cnt(hy, dispatchFrom));
        if (problems.length) {
            console.log('[FAIL] Patch 7: renderer anchors not unique (' + problems.join(' ') + ') - skipping');
            process.exitCode = 1;
        } else {
            hy = hy.replace(sigFrom, sigTo).replace(callFrom, callTo).replace(fnFrom, fnTo)
                .replace(dispatchFrom, dispatchTo).replace(skipFrom, skipTo);
            fs.writeFileSync(hybridPath, hy);
            console.log('[APPLIED] Patch 7a: prepareRenderView computes the reuse key and caches the order');
            console.log('[APPLIED] Patch 7b: projector.dispatch + radix sort are skipped on reuse');
        }
        // 7c: manager 把 sortNeeded 透过去
        const mgFrom = '\t\t\t\tthis.renderer.prepareRenderView(this.world, lastState, this._fillRenderViewParams());';
        const mgTo = '\t\t\t\tthis.renderer.prepareRenderView(this.world, lastState, this._fillRenderViewParams(), this.sortNeeded);';
        if (cnt(mg, mgFrom) === 1) {
            fs.writeFileSync(managerPath, mg.replace(mgFrom, mgTo));
            console.log('[APPLIED] Patch 7c: manager passes sortNeeded into prepareRenderView');
        } else if (mg.includes('prepareRenderView(this.world, lastState, this._fillRenderViewParams(), this.sortNeeded)')) {
            console.log('[OK] Patch 7c already applied');
        } else {
            console.log('[FAIL] Patch 7c: manager anchor not found - the per-frame work stays');
            process.exitCode = 1;
        }
    }
}

// Patch 8（一次性告警根除，2026-10-09）：让 unified 默认材质在 WebGPU 双附件 MRT 下合法。
//
// 症状：导入后第一帧控制台出现一次性告警（3 条，之后不再出现）
//   "Color target has no corresponding fragment stage output ... targets[1]"
//   → Invalid RenderPipeline → Invalid CommandBuffer（_p-PassEncoder RT:cameraColor）。
// 根因：引擎按 layer 惰性建 hybrid 材质（GSplatDirector.update→createManager 已在 pass 编码中），
//   第一帧用引擎默认片元 frag/gsplat.js 的 forward 分支（只写 output.color）画到双附件 splatTarget；
//   而 SplatRoom 的双输出片元要下一帧才装得上（详见 docs/verify-套件排查结论-2026-10-08.md §3）。
// 修法（两步缺一不可，因为 FragmentOutput 结构是 webgpu-shader-processor-wgsl.js 扫描
//   output.colorN= 赋值生成的，而 pcOutType_i 别名又来自 fragmentOutputTypes）：
//   ① forward 分支补写 output.color1；② 给 hybrid _material 补 fragmentOutputTypes 两路。
// 风险面：frag/gsplat.js 是共享片元，但 WGSL forward 分支只在 WebGPU 的 GPU 排序（hybrid）通路
//   编译；WebGL2 走 CPU 排序（quad renderer）+ GLSL，不受本补丁影响（本补丁只改 WGSL + hybrid 材质，
//   且 quad renderer 的 GLSL 材质不写 output.color1、也不改 fragmentOutputTypes）。
const fragGsplatPath = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'frag', 'gsplat.js');
const srMarker8 = 'SplatRoom patch 8';
const countOcc = (s, n) => s.split(n).length - 1;

// 8a: WGSL gsplat forward 分支补写 output.color1
if (fs.existsSync(fragGsplatPath)) {
    let fg = fs.readFileSync(fragGsplatPath, 'utf8');
    if (fg.includes(srMarker8)) {
        console.log('[OK] Patch 8 already applied: gsplat forward writes output.color1');
    } else {
        const anchor = '\t\toutput.color = vec4f(fragColor.xyz * fragColor.a, fragColor.a);';
        if (countOcc(fg, anchor) !== 1) {
            console.log('[FAIL] Patch 8a: gsplat forward output.color anchor not unique (' + countOcc(fg, anchor) + ')');
            process.exitCode = 1;
        } else {
            fg = fg.replace(anchor, anchor + '\n\t\t// ' + srMarker8 + ': 双附件 MRT 需要第二个输出（见 apply-patches.js 顶部说明）\n\t\toutput.color1 = vec4f(0.0);');
            fs.writeFileSync(fragGsplatPath, fg);
            console.log('[APPLIED] Patch 8a: gsplat forward branch writes output.color1');
        }
    }
} else {
    console.log('[SKIP] Patch 8a: ' + fragGsplatPath + ' not found');
}

// 8b: hybrid _material 补 fragmentOutputTypes（只认唯一 uniqueName，别误伤 _pickMaterial）
if (fs.existsSync(hybridPath)) {
    let hy = fs.readFileSync(hybridPath, 'utf8');
    if (hy.includes('fragmentOutputTypes: [\'vec4\', \'vec4\']')) {
        console.log('[OK] Patch 8b already applied: hybrid material declares 2 fragment outputs');
    } else {
        const anchor = '\t\t\tuniqueName: "UnifiedSplatHybridMaterial",\n\t\t\tvertexWGSL: \'#include "gsplatHybridVS"\',\n\t\t\tfragmentWGSL: \'#include "gsplatPS"\',';
        if (countOcc(hy, anchor) !== 1) {
            console.log('[FAIL] Patch 8b: hybrid material anchor not unique (' + countOcc(hy, anchor) + ')');
            process.exitCode = 1;
        } else {
            hy = hy.replace(anchor, anchor + '\n\t\t\tfragmentOutputTypes: [\'vec4\', \'vec4\'],');
            fs.writeFileSync(hybridPath, hy);
            console.log('[APPLIED] Patch 8b: hybrid _material declares fragmentOutputTypes vec4 x 2');
        }
    }
} else {
    console.log('[SKIP] Patch 8b: ' + hybridPath + ' not found');
}

// Patch 9（transform-palette 在 unified 通路生效，2026-10-09）：让 copy-to-workbuffer 片元
// 应用我们的 per-splat 变换调色板。
//
// 症状：WebGPU（默认后端 = unified/GPU 排序）上拖变换 gizmo（移动/旋转/缩放）画面毫无反应；
//   `verify-transform-palette` 的「palette transform moves the splats」恒为 0 px。
// 根因（两处，缺一不可，见 docs/verify-套件排查结论-2026-10-08.md §1 第五~十一轮）：
//   ① 索引纹理没绑上。`splatTransform` 原先是 SplatRoom 手搓的一张裸 `Texture`，只靠
//      `material.setParameter` 撞名字——那只能命中**每实例**材质。引擎真正给 copy-to-workbuffer
//      材质做的绑定是 `GSplatResourceBase.configureMaterial()` 里
//      `for (const [name, texture] of this.streams.textures) material.setParameter(name, texture)`，
//      即**流（stream）纹理**；`splatColor`/`transformA`/`transformB` 正是这样绑的。
//      （SplatRoom 侧改成 `format.addExtraStreams(...)` 注册，见 src/splat/splat.ts。）
//   ② work buffer 是**世界空间快照**，变换改了必须强制重传一次，否则投影器读到的还是旧 center。
//      （SplatRoom 侧 `scene.ts` 的 `ensureUnifiedTransformRefresh()` 负责。）
// 本补丁只做第 ①/② 之外的最后一块：**在 copy-to-workbuffer 里真的把矩阵乘上去**。
//
// 为什么落点在这里（不能放投影器）：unified 的 work buffer 存**世界空间** center，
//   而变换调色板的矩阵是**局部空间**的；copy-to-workbuffer 这一步正是 local→world 的转换点，
//   在这里先对**局部** center 施加 M、再做 `matrix_model *`，与 per-instance 通的
//   `model * transpose(M) * local` 完全等价。投影器的 `modifySplatCenter` 拿到的已经是世界坐标，
//   套局部矩阵会错。
//
// 数学约定（与 `src/splat/transform-palette.ts` / `splat-shader-wgsl.ts` 逐位对齐）：
//   · 调色板每矩阵占 3 个 texel，每行 512 个矩阵（= 512*3 个 texel 宽）；
//     texel0/1/2 分别是 M 的**第 0/1/2 列**（xyz = 线性部分，w = 平移分量）。
//   · center：`c' = L·c + t`（与 `model * transpose(M)` 等价，M 为局部变换）。
//   · 线性部分走极分解 `L = R·S`：gizmo 的线性部分就是「旋转 ∘ 缩放」，于是
//     `col_i(L) = s_i · (R 的第 i 列)` ⇒ **归一化直接取回 R，长度就是 S 的对角**（无需迭代求逆）。
//     rotation ← `model_rotation ∘ R ∘ srcRotation`（与引擎自己在同文件里的
//     `quatMul(model_rotation, srcRotation)` 同一约定，四元数分量序 xyzw）；
//     scale ← `srcScale * diag(S)`，再交给原来的 `model_scale *`。
//   · 无旋转/无缩放（纯平移）时 R = I、S = I ⇒ 对译文逐位精确、对现有画面零影响。
// 风险面：本 chunk 只在 WebGPU 的 GPU 排序（hybrid/unified）通路编译；WebGL2 走
//   per-instance（quad renderer）+ GLSL + `splat-shader.ts`，不受影响。
const copyToWorkbufferPath = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'frag', 'gsplatCopyToWorkbuffer.js');
const srMarker9 = 'SplatRoom patch 9';

if (fs.existsSync(copyToWorkbufferPath)) {
    let cw = fs.readFileSync(copyToWorkbufferPath, 'utf8');
    if (cw.includes(srMarker9)) {
        console.log('[OK] Patch 9 already applied: copy-to-workbuffer applies the palette transform');
    } else {
        const declAnchor = '\n@fragment\nfn fragmentMain(input: FragmentInput) -> FragmentOutput {';
        const elseAnchor = '\t#else\n' +
            '\t\tvar modelCenter = getCenter();\n' +
            '\t\tworldCenter = (uniform.matrix_model * vec4f(modelCenter, 1.0)).xyz;\n' +
            '\t\tvar center: SplatCenter;\n' +
            '\t\tinitCenter(modelCenter, &center);\n' +
            '\t\tlet srcRotation = getRotation().yzwx;\n' +
            '\t\tlet srcScale = getScale();';

        const declCode = '\n' +
            '// ' + srMarker9 + ': per-splat palette transform (SplatRoom).\n' +
            '// splatTransform is declared by the engine from the format stream list\n' +
            '// (storage = GSPLAT_STREAM_RESOURCE), so only the palette needs declaring here.\n' +
            '// NOT applied through the projector: the work buffer stores world-space\n' +
            '// centers, and this is the local -> world step.\n' +
            'var transformPalette: texture_2d<f32>;\n' +
            '\n' +
            'fn srQuatFromMat3(m: mat3x3f) -> vec4f {\n' +
            '\tlet tr: f32 = m[0][0] + m[1][1] + m[2][2];\n' +
            '\tif (tr > 0.0) {\n' +
            '\t\tlet s: f32 = sqrt(tr + 1.0) * 2.0;\n' +
            '\t\treturn vec4f((m[1][2] - m[2][1]) / s, (m[2][0] - m[0][2]) / s, (m[0][1] - m[1][0]) / s, 0.25 * s);\n' +
            '\t}\n' +
            '\tif (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {\n' +
            '\t\tlet s: f32 = sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]) * 2.0;\n' +
            '\t\treturn vec4f(0.25 * s, (m[0][1] + m[1][0]) / s, (m[2][0] + m[0][2]) / s, (m[1][2] - m[2][1]) / s);\n' +
            '\t}\n' +
            '\tif (m[1][1] > m[2][2]) {\n' +
            '\t\tlet s: f32 = sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]) * 2.0;\n' +
            '\t\treturn vec4f((m[0][1] + m[1][0]) / s, 0.25 * s, (m[1][2] + m[2][1]) / s, (m[2][0] - m[0][2]) / s);\n' +
            '\t}\n' +
            '\tlet s: f32 = sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]) * 2.0;\n' +
            '\treturn vec4f((m[2][0] + m[0][2]) / s, (m[1][2] + m[2][1]) / s, 0.25 * s, (m[0][1] - m[1][0]) / s);\n' +
            '}\n' +
            '\n' +
            '// Apply the local-space palette matrix for this splat. rotation is xyzw,\n' +
            '// matching getRotation().yzwx and the engine quatMul convention.\n' +
            'fn applyPaletteTransform(center: ptr<function, vec3f>, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {\n' +
            '\tlet transformIndex: u32 = textureLoad(splatTransform, splat.uv, 0).r;\n' +
            '\tif (transformIndex == 0u) {\n' +
            '\t\treturn;\n' +
            '\t}\n' +
            '\t// 512 matrices per palette row (must match src/splat/transform-palette.ts).\n' +
            '\tlet u: i32 = i32(transformIndex % 512u) * 3;\n' +
            '\tlet v: i32 = i32(transformIndex / 512u);\n' +
            '\tlet c0: vec4f = textureLoad(transformPalette, vec2i(u, v), 0);\n' +
            '\tlet c1: vec4f = textureLoad(transformPalette, vec2i(u + 1, v), 0);\n' +
            '\tlet c2: vec4f = textureLoad(transformPalette, vec2i(u + 2, v), 0);\n' +
            '\tlet l0: vec3f = c0.xyz;\n' +
            '\tlet l1: vec3f = c1.xyz;\n' +
            '\tlet l2: vec3f = c2.xyz;\n' +
            '\t// 调色板没绑上（读到全 0）时**不做变换**，而不是把缩放乘成 0（那会让模型整个消失）。\n' +
            '\tif (length(l0) + length(l1) + length(l2) < 1e-6) {\n' +
            '\t\treturn;\n' +
            '\t}\n' +
            '\tlet c: vec3f = *center;\n' +
            '\t*center = l0 * c.x + l1 * c.y + l2 * c.z + vec3f(c0.w, c1.w, c2.w);\n' +
            '\t// polar decomposition L = R * S, exact for rotate-then-scale (what the gizmo builds)\n' +
            '\tlet k: f32 = 1e-8;\n' +
            '\tlet s0: f32 = max(length(l0), k);\n' +
            '\tlet s1: f32 = max(length(l1), k);\n' +
            '\tlet s2: f32 = max(length(l2), k);\n' +
            '\tlet r: mat3x3f = mat3x3f(l0 / s0, l1 / s1, l2 / s2);\n' +
            '\t*rotation = vec4f(quatMul(half4(srQuatFromMat3(r)), half4(*rotation)));\n' +
            '\t*scale = *scale * vec3f(s0, s1, s2);\n' +
            '}\n' +
            '@fragment\n' +
            'fn fragmentMain(input: FragmentInput) -> FragmentOutput {';

        const elseCode = '\t#else\n' +
            '\t\tvar modelCenter = getCenter();\n' +
            '\t\tvar srcRotation: vec4f = getRotation().yzwx;\n' +
            '\t\tvar srcScale: vec3f = getScale();\n' +
            '\t\t// ' + srMarker9 + ': palette transform in LOCAL space, before the model transform.\n' +
            '\t\tapplyPaletteTransform(&modelCenter, &srcRotation, &srcScale);\n' +
            '\t\tworldCenter = (uniform.matrix_model * vec4f(modelCenter, 1.0)).xyz;\n' +
            '\t\tvar center: SplatCenter;\n' +
            '\t\tinitCenter(modelCenter, &center);';

        const problems = [];
        if (countOcc(cw, declAnchor) !== 1) problems.push('decl anchor x' + countOcc(cw, declAnchor));
        if (countOcc(cw, elseAnchor) !== 1) problems.push('else anchor x' + countOcc(cw, elseAnchor));
        if (problems.length) {
            console.log('[FAIL] Patch 9: anchors not unique (' + problems.join(', ') + ') - skipping');
            process.exitCode = 1;
        } else {
            cw = cw.replace(declAnchor, declCode);
            cw = cw.replace(elseAnchor, elseCode);
            fs.writeFileSync(copyToWorkbufferPath, cw);
            console.log('[APPLIED] Patch 9: copy-to-workbuffer applies the per-splat palette transform');
        }
    }
} else {
    console.log('[SKIP] Patch 9: ' + copyToWorkbufferPath + ' not found');
}

// Patch 10（裁剪盒：让盒内判定不再依赖相机，2026-10-09）：
// 把**世界中心**写进投影器的 projCache，供顶点着色器直接算盒内坐标。
//
// 症状（真机扫描件 spirula.ply 776,185 点复现，见 docs/裁剪盒-相机矩阵错配-2026-10-09.md）：
//   裁剪盒装得下 **100%** 的高斯中心（countSplatsInside = 776185/776185、模型中心的盒内坐标 = 0.001），
//   但关掉「显示外部（预览）」后视口底行点亮率 99/100/100/100 → **47/68/77/59**，成片消失；
//   关掉裁切立刻精确恢复（99/100/99/89）。**WebGL2 同一盒子同一相机五步完全不变** ⇒ unified 独有。
// 根因：unified 顶点着色器用 `srClipToBoxLocal × projCache里的clip / w` 反推盒内坐标，而
//   `srClipToBoxLocal = inv(盒世界) × inv(cam.viewMatrix) × inv(cam.projectionMatrix)`（JS 侧），
//   projCache 里的 clip 却是**引擎投影器**用 `uniforms.viewProj` 算的
//   （`clipPos = uniforms.viewProj * vec4(center,1)`）。两套矩阵一旦不一致，反投影出的世界点就偏，
//   再被**盒子最薄的那个轴**放大（spirula 盒半长 0.604/**0.202**/0.592 ⇒ 约 0.03 的误差 = 0.15 的盒内坐标）。
//   着色器自带探针实测：`cropBoxProbe=3`（输出 splat **中心**的 max|盒内坐标|）在模型底部读到
//   **0.82~1.02**，而所有中心都在盒内、本该 ≤0.5。已排除：`cam.viewMatrix` 与
//   `inverse(相机节点世界变换)` **逐位相同**（差 0.000000）⇒ 不是矩阵过期。
//
// 修法：投影器本来就握着 `projected.center`（改完 modifySplatCenter 的**世界中心**），
//   把它写进 projCache 的空槽位，顶点着色器用 `srWorldToBox`（= inv(盒世界)，**不含相机**）
//   直接算盒内坐标。⇒ 判定与"引擎投影器用的 viewProj 是否等于组件上的投影矩阵"彻底无关。
//   角点那份仍走旧的 clip 差值（相机误差在"角点−中心"的差值里基本抵消），只用于软边。
//
// 代价：projCache 的步长 9 → 12（多 3 个 f32 存世界中心）。`CACHE_STRIDE` 是**单一常量**
//   （`gsplat-projector-constants.js`），投影器与 hybrid 绘制两侧都以 `{CACHE_STRIDE}` 定义注入，
//   缓存 buffer 也是 `capacity * cacheStride * 4` ⇒ 改一处两边同步、分配自动跟上。
const projectorConstantsPath = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-projector-constants.js');
const projectorComputePath = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'compute-gsplat-projector.js');
const srMarker10 = 'SplatRoom patch 10';

// 10a: CACHE_STRIDE 9 -> 12
if (fs.existsSync(projectorConstantsPath)) {
    let pc10 = fs.readFileSync(projectorConstantsPath, 'utf8');
    if (pc10.includes(srMarker10)) {
        console.log('[OK] Patch 10a already applied: projCache stride is 12');
    } else {
        const anchor = 'const CACHE_STRIDE = 9;';
        if (countOcc(pc10, anchor) !== 1) {
            console.log('[FAIL] Patch 10a: CACHE_STRIDE anchor not unique (' + countOcc(pc10, anchor) + ')');
            process.exitCode = 1;
        } else {
            pc10 = pc10.replace(anchor,
                '// ' + srMarker10 + ': 9 -> 12 —— 多 3 个 f32 给"每 splat 的世界中心"，\n' +
                '// 让裁剪盒的盒内判定不必再经过相机（见 scripts/apply-patches.js 的 Patch 10 说明）。\n' +
                'const CACHE_STRIDE = 12;');
            fs.writeFileSync(projectorConstantsPath, pc10);
            console.log('[APPLIED] Patch 10a: projCache stride 9 -> 12');
        }
    }
} else {
    console.log('[SKIP] Patch 10a: ' + projectorConstantsPath + ' not found');
}

// 10b: 投影器把世界中心写进槽 9..11
if (fs.existsSync(projectorComputePath)) {
    let pj = fs.readFileSync(projectorComputePath, 'utf8');
    if (pj.includes(srMarker10)) {
        console.log('[OK] Patch 10b already applied: projector writes the world centre into projCache');
    } else {
        const anchor = '\t\tprojCache[base + 8u] = projected.splatId;';
        if (countOcc(pj, anchor) !== 1) {
            console.log('[FAIL] Patch 10b: splatId anchor not unique (' + countOcc(pj, anchor) + ')');
            process.exitCode = 1;
        } else {
            pj = pj.replace(anchor, anchor + '\n' +
                '\t\t// ' + srMarker10 + ': 世界中心（改完 modifySplatCenter 的那份），槽 9..11。\n' +
                '\t\t// 裁剪盒用它 + inv(盒世界) 直接算盒内坐标 ⇒ 不再依赖相机矩阵。\n' +
                '\t\tprojCache[base + 9u] = bitcast<u32>(projected.center.x);\n' +
                '\t\tprojCache[base + 10u] = bitcast<u32>(projected.center.y);\n' +
                '\t\tprojCache[base + 11u] = bitcast<u32>(projected.center.z);');
            fs.writeFileSync(projectorComputePath, pj);
            console.log('[APPLIED] Patch 10b: projector writes the world centre (slots 9..11)');
        }
    }
} else {
    console.log('[SKIP] Patch 10b: ' + projectorComputePath + ' not found');
}

// Patch 11（导出/视频的高斯足迹按**画布**尺寸算，2026-10-09）：投影器的视口必须等于渲染目标尺寸。
//
// 症状（真机扫描件 spirula.ply 776,185 点，同一相机、同一长宽比，只改导出分辨率）：
//   模型在帧内的**外接框**几乎不变（96~98% × 64~70%），但**框内填充率**随分辨率单调掉：
//     320x200 → 87.67%   640x400 → 72.66%   960x600 → 66.67%   1600x1000 → 60.28%   3200x2000 → 53.42%
//   框内"空洞率"反向单调涨：0.11% → 0.90% → 2.94% → 3.91% → **6.84%**。
//   WebGL2 同一组五个尺寸**逐项不变**（填充率 61.20 / 61.23 / 61.25 / 61.13 / 61.18，极差 0.12%）
//   ⇒ unified（WebGPU GPU 排序）独有。用户现象：4K 导出/视频里模型**半透明、有碎点**，
//   而「当前」分辨率导出（= 画布尺寸）逐像素正确。
//
// 另一组对照（导出尺寸**固定** 1600x1000，只改浏览器窗口 = 画布）：
//   画布 640x367 → 填充 53.72% / 空洞 10.31%；1280x767 → 60.28% / 3.91%；2560x1567 → **70.51% / 0.83%**
//   ⇒ 足迹跟着**画布**走，而不是跟着导出目标走。
//
// 根因（两处消费者拿到了不同的视口）：
//   ① 投影器：`viewportWidth = rt ? rt.width : this.device.width`，其中 `rt = cameraComponent.renderTarget`。
//      SplatRoom 的主相机**从不设置** `cameraComponent.renderTarget`（它用自己的 mainTarget 作为 app 的
//      渲染目标；运行时读到的值恒为 **null**）⇒ 投影器永远拿到 `device.width/height` = **画布**尺寸。
//      而 `focal = viewportWidth * projMat[0]`，`projMat[0] = 1/tan(hfov/2)` 与尺寸无关
//      ⇒ **像素空间**的二维协方差（v1/v2 椭圆轴）整条按画布像素算。
//   ② 顶点着色器：`clipOffset = corner * v1v2 * uniform.viewport_size.zw`，而 `viewport_size`
//      是引擎 `renderer.js` 按**当前渲染目标**写进去的（实测 3200x2000 导出时 = 3200x2000）。
//   两侧除法/乘法的视口不一致 ⇒ 画出来的半径整体差 **画布/目标** 倍：
//     3200x2000 导出 + 1280 画布 ⇒ 半径只有 0.4 倍（面积 16%）⇒ 半透明 + 碎点；
//     640x400 导出 ⇒ 半径 2 倍（面积 4 倍）⇒ 糊成一片、框内填充率虚高。
//   `device.width == 目标宽度`（导出 = 窗口尺寸）时比值恰好为 1 ⇒ 那一档是对的（用户的「当前」档）。
//
// 修法：SplatRoom 把当前渲染目标尺寸挂到 `globalThis.__SPLATROOM_RENDER_SIZE__`
//   （`src/camera/camera.ts` 的 `rebuildRenderTargets()`，即 mainTarget 真正被建/改尺寸的地方），
//   本补丁只在**没有** `cameraComponent.renderTarget` 时用它兜底。有 rt 的通路（相机 PiP 预览
//   `camera-preview.ts` 会显式设置）与拾取通路（显式传 width/height）都不受影响；
//   正常浏览时目标尺寸 == 画布尺寸 ⇒ 数值逐位不变，WebGL2 更是完全不经过这条通路。
const srMarker11 = 'SplatRoom patch 11';
if (fs.existsSync(hybridPath)) {
    let hy11 = fs.readFileSync(hybridPath, 'utf8');
    if (hy11.includes(srMarker11)) {
        console.log('[OK] Patch 11 already applied: projector viewport follows the render target');
    } else {
        const anchor11 = '\t\tconst viewportWidth = Math.floor((xrView ? xrView.viewport.z : rt ? rt.width : this.device.width) * rect.z);\n' +
            '\t\tconst viewportHeight = Math.floor((xrView ? xrView.viewport.w : rt ? rt.height : this.device.height) * rect.w);';
        if (countOcc(hy11, anchor11) !== 1) {
            console.log('[FAIL] Patch 11: viewport anchor not unique (' + countOcc(hy11, anchor11) + ') - skipping');
            process.exitCode = 1;
        } else {
            const replacement11 = '\t\t// ' + srMarker11 + ': 没有 cameraComponent.renderTarget 时不要退回**画布**尺寸。\n' +
                '\t\t// 顶点着色器用引擎按**渲染目标**写的 viewport_size 把像素足迹换算成裁剪空间，\n' +
                '\t\t// 两侧视口不一致会让每颗高斯的半径整体差 canvas/target 倍（导出 4K 时半透明、有碎点）。\n' +
                '\t\tconst srRenderSize = globalThis.__SPLATROOM_RENDER_SIZE__;\n' +
                '\t\tconst srViewportW = srRenderSize && srRenderSize.width > 0 ? srRenderSize.width : this.device.width;\n' +
                '\t\tconst srViewportH = srRenderSize && srRenderSize.height > 0 ? srRenderSize.height : this.device.height;\n' +
                '\t\tconst viewportWidth = Math.floor((xrView ? xrView.viewport.z : rt ? rt.width : srViewportW) * rect.z);\n' +
                '\t\tconst viewportHeight = Math.floor((xrView ? xrView.viewport.w : rt ? rt.height : srViewportH) * rect.w);';
            hy11 = hy11.replace(anchor11, replacement11);
            fs.writeFileSync(hybridPath, hy11);
            console.log('[APPLIED] Patch 11: projector viewport follows the render target size');
        }
    }
} else {
    console.log('[SKIP] Patch 11: ' + hybridPath + ' not found');
}

// Patch 13（**正确性补丁**，2026-10-12）：并列决胜位放在键的**下方**，深度位完整保留。
//
// 症状（用户）："模型转到顶视图时，后面的高斯切入了" + "webgpu 顶部视图动也不会恢复"。
// 机制（已实测定案，见 docs/顶视图排序错乱-并列决胜位与分箱位预算-2026-10-11.md）：
//   顶视看地板/平面时**大量高斯深度真值并列**；GPU 基数排序是稳定排序 ⇒ 并列项保持"输入次序"
//   = 每帧由 atomicAdd 重新分配的槽位序 ⇒ 每次重排换一个顺序；极点处转 azim 既不改变相机位置
//   也不改变朝向 ⇒ 复用键（Patch 7）不变、不触发重排 ⇒ 画面卡在历史顺序，抖动后又换一个。
// 与 Patch 6 的区别（**关键**）：Patch 6 是"原地替换键的低 N 位" ⇒ 远场 bin 的深度分辨率被砍成
//   1/2^N（5M 时 119,837 → 1,872 级、步长 ≈ 高斯自身尺寸）⇒ 特定角度（顶视）碎掉，当年因此被关。
//   本补丁把 24 位深度键**整体左移 N 位**、低 N 位放源行号低位 ⇒ 深度分辨率**零损失**；
//   前提是排序位宽同步 = 深度位 + N（否则左移会把高位挤出排序窗口 —— 那正是老版崩掉的原因）。
// 实测（_tmp/probe-ortho-reuse.cjs，5M 模型，极点"直切正交 vs 抖动后正交"的图差 meanAbs / >3 像素占比）：
//   现状 1.596 / 14.0%  →  本补丁 0.030 / 0.1%（降 53×）；深场分辨率保持 119,837 级。
// 对照：Patch 6（偷深度）0.138 / 0.8%；权重拉平无效（1.65）；只做组内前缀和 1.466。
// 代价：基数排序多一趟（radixBits=8 ⇒ 24 位 3 趟 → 深度位+8 时 4 趟）。
// ⚠️ 2026-12-14（V4 → playcanvas 2.24.3）：**本补丁退役**（连同它一直以来的"被 15 覆盖"状态）。
//   2.24.3 把默认透视路径的深度键换成了上游自己的 `logSortKey`（满精度单调映射），
//   分箱键只剩 ortho/fisheye 走 ⇒ 本补丁要改的两处锚点已不存在。
//   需要 2.21.3 的旧行为请 checkout commit `33b7fe5`。
const srMarker13 = 'SplatRoom patch 13';
const srTieShift = parseInt(process.env.SPLATROOM_TIE_SHIFT || '8', 10);
const srPatch13Retired = true;                      // ← 退役开关（2.24.3 起为 true）
const projChunk13 = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'compute-gsplat-projector.js');
const hybrid13 = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-hybrid-renderer.js');
if (srPatch13Retired) {
    console.log('[SKIP] Patch 13: retired for playcanvas 2.24.x (upstream logSortKey replaces the binned key)');
} else if (srTieShift > 0 && fs.existsSync(projChunk13) && fs.existsSync(hybrid13)) {
    const shiftMask = (1 << srTieShift) - 1;
    let pc13 = fs.readFileSync(projChunk13, 'utf8');
    let hy13 = fs.readFileSync(hybrid13, 'utf8');
    if (pc13.includes(srMarker13) && hy13.includes(srMarker13)) {
        console.log('[OK] Patch 13 already applied: tie bits below the key (shift ' + srTieShift + ')');
    } else {
        const keyAnchor = '\t\tsortKey = u32(binWeights[bin].base + binWeights[bin].divider * binFrac);';
        const sortCallAnchor = '\t\treturn gpuSorter.sortIndirect(\n\t\t\tprojector.sortKeys,\n\t\t\telementCount,\n\t\t\troundedNumBits,';
        const okKey = pc13.includes(keyAnchor);
        const okCall = hy13.includes(sortCallAnchor);
        if (!okKey || !okCall) {
            console.log('[FAIL] Patch 13: anchors not found (key=' + okKey + ' call=' + okCall + ') - skipping');
            process.exitCode = 1;
        } else {
            pc13 = pc13.replace(keyAnchor,
                '\t\t// ' + srMarker13 + '：并列决胜位在键的下方（深度键整体左移 ' + srTieShift + ' 位，深度位零损失）。\n' +
                '\t\t// 与 Patch 6（原地替换低位、远场分辨率砍成 1/2^' + srTieShift + '）根本不同；\n' +
                '\t\t// 前提：排序位宽 = 深度位 + ' + srTieShift + '（见 gsplat-hybrid-renderer.js 的 sortIndirect 调用）。\n' +
                '\t\tsortKey = (u32(binWeights[bin].base + binWeights[bin].divider * binFrac) << ' + srTieShift + 'u) | (projected.splatId & ' + shiftMask + 'u);');
            hy13 = hy13.replace(sortCallAnchor,
                '\t\treturn gpuSorter.sortIndirect(\n\t\t\tprojector.sortKeys,\n\t\t\telementCount,\n' +
                '\t\t\t// ' + srMarker13 + '：排序位宽 = 深度位 + 并列决胜位（投影器侧 bucketCount 仍按 roundedNumBits\n' +
                '\t\t\t// 计算 ⇒ 深度分辨率零损失，只是排序多覆盖 ' + srTieShift + ' 位低位）。\n' +
                '\t\t\troundedNumBits + ' + srTieShift + ',');
            fs.writeFileSync(projChunk13, pc13);
            fs.writeFileSync(hybrid13, hy13);
            console.log('[APPLIED] Patch 13: tie bits below the key (shift ' + srTieShift + ', sort bits +' + srTieShift + ')');
        }
    }
} else {
    console.log('[SKIP] Patch 13: disabled or engine files missing (SPLATROOM_TIE_SHIFT=' + srTieShift + ')');
}

// Patch 14（**可观测性补丁**，2026-10-13）：给 unified 排序通路装一个默认关闭的自检钩子。
//
// 目的：排序这类"静默变错"的缺陷，光看画面分不清是**键算错**、**并列拆不开**、还是**结果没被用上**。
// 这个钩子让探针直接读到引擎**当帧真实使用**的分箱参数与排序键，把猜测换成数字：
//   • __SPLATROOM_SORT_DEBUG__ = {}       ⇒ 每帧记录 minDist/maxDist/range/numBits/位姿/binWeights
//   • __SPLATROOM_SORT_DEBUG__.keepKeys=1 ⇒ 额外让基数排序**不原地破坏** sortKeys，
//     这样投影器写入的原始键能被回读（"键到底算成什么样"的唯一直接证据）。
// 默认关闭时开销 = 每帧一次 globalThis 属性读取，不影响渲染路径。
// 它是排序回归测试的取证底座：docs/verify 里的排序回归套件依赖这两个字段。
const srMarker14 = 'SplatRoom patch 14';
const hybrid14 = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-hybrid-renderer.js');
const proj14 = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-projector.js');
if (fs.existsSync(hybrid14)) {
    let hy14 = fs.readFileSync(hybrid14, 'utf8');
    if (hy14.includes(srMarker14)) {
        console.log('[OK] Patch 14 already applied: sort self-check hook (hybrid renderer)');
    } else {
        // ⚠️ 2.24.3 重锚：`computeDistanceRange` 的返回值改成**解构赋值**（括号包裹），
        //    且 `radixBits` 不再是局部变量（改成 `gpuSorter.radixBits`）；新增 `stochastic`。
        //
        // ⚠️⚠️ 2.24.3 的**作用域陷阱**（2026-12-14 实测踩到，每帧 `ReferenceError: srSortDbg is
        //    not defined` ⇒ 渲染循环被打断、unified 通路一个像素都出不来）：
        //    2.21.3 里 `const { minDist, maxDist } = this.computeDistanceRange(...)` 在**函数体顶层**，
        //    2.24.3 把同样的解构赋值搬进了 `if (!stochastic) { ... }` 块里 —— 于是把
        //    `const srSortDbg = ...` 挂在它后面就会被困在块作用域，而下面 sortIndirect 那句
        //    `!(srSortDbg && srSortDbg.keepKeys)` 在**函数体顶层**使用 ⇒ ReferenceError。
        //    修法：声明提到函数顶层（挂在 `let maxDist = 1;` 之后），填充块仍留在数据算出来的地方。
        const anchorDecl14 = '\t\tlet maxDist = 1;';
        const anchorParams14 = '\t\t\t({ minDist, maxDist } = this.computeDistanceRange(worldState, cameraNode, params.radialSorting));';
        const anchorDestructive14 = '\t\t\tvoid 0,\n\t\t\tfalse,\n\t\t\ttrue\n\t\t\t// destructiveKeys: projector overwrites sortKeys each frame before the sort';
        const okD14 = hy14.includes(anchorDecl14);
        const okP14 = hy14.includes(anchorParams14);
        const okX14 = hy14.includes(anchorDestructive14);
        if (!okD14 || !okP14 || !okX14) {
            console.log('[FAIL] Patch 14: hybrid anchors not found (decl=' + okD14 + ' params=' + okP14 + ' destructive=' + okX14 + ') - skipping');
            process.exitCode = 1;
        } else {
            // 声明提到函数顶层（避开 2.24.3 的 if (!stochastic) 块作用域）
            hy14 = hy14.replace(anchorDecl14, anchorDecl14 + '\n' +
                '\t\t// ' + srMarker14 + '：排序自检钩子（默认关闭 ⇒ 每帧只有一次属性读取的开销）。\n' +
                '\t\t// ⚠️ 声明必须在**函数顶层**：填充块在 if (!stochastic) 里（2.24.3 把距离解构搬进去了），\n' +
                '\t\t// 而 sortIndirect 那句 !(srSortDbg && …) 在顶层用 —— 声明放进块里就每帧 ReferenceError。\n' +
                '\t\tconst srSortDbg = typeof globalThis !== \'undefined\' ? globalThis.__SPLATROOM_SORT_DEBUG__ : null;');
            // 填充块留在数据算出来的位置
            hy14 = hy14.replace(anchorParams14, anchorParams14 + '\n' +
                '\t\t\tif (srSortDbg) {\n' +
                '\t\t\t\tconst srCamPos = cameraNode.getPosition();\n' +
                '\t\t\t\tconst srCamFwd = cameraNode.forward;\n' +
                '\t\t\t\tsrSortDbg.renderer = this;\n' +
                '\t\t\t\tsrSortDbg.last = {\n' +
                '\t\t\t\t\tminDist, maxDist, range: maxDist - minDist,\n' +
                '\t\t\t\t\tinvRange: maxDist > minDist ? 1 / (maxDist - minDist) : 1,\n' +
                '\t\t\t\t\tnumBits: roundedNumBits, radixBits: gpuSorter.radixBits, elementCount,\n' +
                '\t\t\t\t\tradialSort: !!params.radialSorting, srReuse: !!srReuse,\n' +
                '\t\t\t\t\tstochastic: !!params.stochastic,\n' +
                '\t\t\t\t\tviewportWidth, viewportHeight, alphaClip,\n' +
                '\t\t\t\t\tcameraPos: [srCamPos.x, srCamPos.y, srCamPos.z],\n' +
                '\t\t\t\t\tcameraDir: [srCamFwd.x, srCamFwd.y, srCamFwd.z],\n' +
                '\t\t\t\t\tcacheStride: this._cacheStride\n' +
                '\t\t\t\t};\n' +
                '\t\t\t}');
            hy14 = hy14.replace(anchorDestructive14,
                '\t\t\tvoid 0,\n\t\t\tfalse,\n' +
                '\t\t\t// ' + srMarker14 + '：自检打开时让排序**不原地破坏** sortKeys（多一份键副本），\n' +
                '\t\t\t// 这样探针能回读投影器写入的原始键 —— 这是"键到底算成什么样"的唯一直接证据。\n' +
                '\t\t\t!(srSortDbg && srSortDbg.keepKeys)\n' +
                '\t\t\t// destructiveKeys: projector overwrites sortKeys each frame before the sort');
            fs.writeFileSync(hybrid14, hy14);
            console.log('[APPLIED] Patch 14: sort self-check hook (hybrid renderer)');
        }
    }
}
if (fs.existsSync(proj14)) {
    let pj14 = fs.readFileSync(proj14, 'utf8');
    if (pj14.includes(srMarker14)) {
        console.log('[OK] Patch 14 already applied: sort self-check hook (projector)');
    } else {
        const anchorBin14 = '\t\tconst binWeights = this.binWeightsUtil.compute(cameraBin, bucketCount);';
        if (!pj14.includes(anchorBin14)) {
            console.log('[FAIL] Patch 14: projector anchor not found - skipping');
            process.exitCode = 1;
        } else {
            pj14 = pj14.replace(anchorBin14, anchorBin14 + '\n' +
                '\t\t// ' + srMarker14 + '：记录当帧真实生效的分箱参数（自检用）。\n' +
                '\t\tconst srDbg14 = typeof globalThis !== \'undefined\' ? globalThis.__SPLATROOM_SORT_DEBUG__ : null;\n' +
                '\t\tif (srDbg14) {\n' +
                '\t\t\tsrDbg14.lastBin = {\n' +
                '\t\t\t\tcameraBin, bucketCount, numBits, range, invRange, minDist, maxDist,\n' +
                '\t\t\t\tradialSort: !!radialSort,\n' +
                '\t\t\t\tbinWeights: Array.from(binWeights || [])\n' +
                '\t\t\t};\n' +
                '\t\t}');
            fs.writeFileSync(proj14, pj14);
            console.log('[APPLIED] Patch 14: sort self-check hook (projector)');
        }
    }
}

// Patch 14b（**可观测性补丁**，2026-10-13）：让 projCache 可以被回读。
//
// 引擎里 `projCache = new StorageBuffer(device, bytes)` 没带 BUFFERUSAGE_COPY_SRC ⇒
// copyBufferToBuffer 会被 WebGPU 丢弃、mapAsync 出来全是 0 —— 也就是说**投影结果在默认情况下
// 根本无法取证**（sortKeys 带了该 usage，所以只有它能读）。排序问题一旦"静默变错"，
// 没有 center 就无法把键对应回几何，只能靠猜（这一轮为此走了很多弯路）。
// COPY_SRC 只是**允许被复制**，不额外占显存、不影响渲染路径，常开无副作用。
const srMarker14b = 'SplatRoom patch 14b';
const proj14b = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-projector.js');
if (fs.existsSync(proj14b)) {
    let pj14b = fs.readFileSync(proj14b, 'utf8');
    if (pj14b.includes(srMarker14b)) {
        console.log('[OK] Patch 14b already applied: projCache is readable (COPY_SRC)');
    } else {
        const anchor14b = '\t\t\tthis.projCache = new StorageBuffer(this.device, capacity * cacheStride * 4);';
        if (!pj14b.includes(anchor14b)) {
            console.log('[FAIL] Patch 14b: anchor not found - skipping');
            process.exitCode = 1;
        } else {
            pj14b = pj14b.replace(anchor14b,
                '\t\t\t// ' + srMarker14b + '：带 COPY_SRC，否则回读出来全是 0（投影结果无法取证）。\n' +
                '\t\t\tthis.projCache = new StorageBuffer(this.device, capacity * cacheStride * 4, BUFFERUSAGE_COPY_SRC);');
            fs.writeFileSync(proj14b, pj14b);
            console.log('[APPLIED] Patch 14b: projCache is readable (COPY_SRC)');
        }
    }
}

// Patch 15（**正确性根治补丁**，2026-10-13）：深度键改用「保序 u32 映射」，取代分箱量化。
//
// ── 症状 ────────────────────────────────────────────────────────────────────
// 用户："顶部视角（+Y / -Y）附近模型排序错误"。实测（共面地板夹具 + 逐角度扫描）：
// **只有视线垂直于共面平面（elev = ±90）时出错**，其余角度全对。
//
// ── 根因（已实测取证，见 docs/probes/probe-sort-keys.cjs）────────────────────
// 旧键把深度压进 32 个 bin、每个 bin 再量化成 divider 级整数：
//     d        = dist * invRange * numBins
//     binFloat = clamp(d, 0, numBins - 0.001)      ← 罪魁祸首
//     sortKey  = u32(base[bin] + divider[bin] * binFrac) << 8 | tie
// 顶视看一片共面高斯时，真实深度彼此相等、且常常**落在 [minDist,maxDist] 之外**
// （minDist/maxDist 由 AABB 估算，而 center 是导入后经过 Y 轴翻转的世界坐标，两者语义不一致）。
// 于是 d 撞上 clamp 的**上界**：深浅不同的两层被压成同一个 binFrac=0.999 ⇒ **拿到同一个键**。
// GPU 基数排序是稳定排序，键相同 ⇒ 分不开 ⇒ 远层压住近层。
// 实测两层的 depth 双双饱和在 bin 31（distinctDepths 上万，说明键已不携带深度信息）。
//
// ── 为什么"加并列决胜位"（Patch 13）治不好 ────────────────────────────────────
// 决胜位只在"深度键本来就对、只是并列"时有用。这里的错是**键本身丢了深度信息**：
// 两层的深度不同却被压成同一个键，再加多少决胜位也只是把错误顺序固定下来。
// （实测 24 位 vs 32 位排序 A/B 结果逐位相同 —— 与这个判断一致。）
//
// ── 新做法 ───────────────────────────────────────────────────────────────────
// IEEE754 单调映射：不同 float 深度 ⇒ 不同 u32，且保持大小顺序。
//   • 不分箱、不依赖 invRange（range=0 也不会除零/爆炸）
//   • 没有 clamp 上界 ⇒ 深度信息不会被抹掉
//   • 真并列就是并列（数学上本就无先后），不需要决胜位
// 位宽恒定 32（radixBits=8 ⇒ 4 趟，与原来一样 ⇒ 性能中性）。
// ⚠️ 2026-12-14（V4 → playcanvas 2.24.3）：**本补丁退役 —— 上游已经把同一件事做掉了。**
//   2.24.3 的 `compute-gsplat-projector.js` 用 `logSortKey()` 做满精度单调深度键
//   （`bitcast<i32>(value) - sortKeyMinBits`，再按 `sortKeyScale` 缩放进 `numBits`，
//   最后 `maxSortKey - keyFromNear` ⇒ **近 = 大键**，与我们这套同向），
//   并且默认透视路径就走它（`logKeys = !stochastic && (radialMode || !orthographic && !fisheyeMode)`）。
//   分箱键只剩 ortho / fisheye 两条支路，本补丁的两处锚点因此失效。
//   ⇒ 退役。若将来上游这套在顶部共面场景表现不如我们（`verify-sort-order.cjs` 会给出判决），
//   退路是把它当作一条 `SR_` 分支撑起来（而不是继续改写 chunk）。
//   2.21.3 的旧行为（含 32 位排序位宽）见 commit `33b7fe5`。
const srMarker15 = 'SplatRoom patch 15';
// A/B 逃生门：SPLATROOM_SORT_KEY=bin 退回**旧的分箱量化键**。
// 用途：① 验证回归套件真的能抓到这个缺陷（切到 bin ⇒ verify-sort-order.cjs 必须 FAIL）；
//       ② 将来做任何排序改动的 A/B 对照。默认 monotonic（新方案）。
const srSortKeyMode = (process.env.SPLATROOM_SORT_KEY || 'monotonic').toLowerCase();
const srPatch15Retired = true;                      // ← 退役开关（2.24.3 起为 true）
const projChunk15 = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'compute-gsplat-projector.js');
const hybrid15 = path.join(pcRoot, 'scene', 'gsplat-unified', 'gsplat-hybrid-renderer.js');
if (srPatch15Retired) {
    console.log('[SKIP] Patch 15: retired for playcanvas 2.24.x (upstream logSortKey = same idea, full-precision monotone key, near = large key)');
} else if (fs.existsSync(projChunk15) && fs.existsSync(hybrid15)) {
    let pc15 = fs.readFileSync(projChunk15, 'utf8');
    let hy15 = fs.readFileSync(hybrid15, 'utf8');
    const hasNew15 = pc15.includes(srMarker15);
    if (srSortKeyMode === 'bin' && hasNew15) {
        // ---- 反向：还原成分箱量化键（A/B / 回归套件自检用）----
        const newQuant = '\t\t// ' + srMarker15 + '：分箱量化已停用（保留变量声明以防其它 chunk 引用）。\n' +
            '\t\t// 旧写法把深度夹到 clamp(d, 0, numBins-0.001)，顶视共面时会撞上界、把深度信息抹掉。\n' +
            '\t\tlet d = dist * uniforms.invRange * f32(uniforms.numBins);\n' +
            '\t\tlet binFloat = clamp(d, 0.0, f32(uniforms.numBins) - 0.001);\n' +
            '\t\tlet bin = u32(binFloat);\n' +
            '\t\tlet binFrac = binFloat - f32(bin);';
        const oldQuant = '\t\tlet d = dist * uniforms.invRange * f32(uniforms.numBins);\n' +
            '\t\tlet binFloat = clamp(d, 0.0, f32(uniforms.numBins) - 0.001);\n' +
            '\t\tlet bin = u32(binFloat);\n' +
            '\t\tlet binFrac = binFloat - f32(bin);';
        // ⚠️ 顺序很关键：replace() 会改变字符串长度，**必须先 replace、再算 slice 用的索引**。
        //    反过来的话索引会错位、把源文件切坏（第一版就是这么把 WGSL 弄坏的）。
        pc15 = pc15.replace(newQuant, oldQuant);
        const keyIdx = pc15.indexOf('\t\t// ' + srMarker15 + '：深度 -> 保序 u32');
        const keyEndMark = '\t\tsortKey = srKey;';
        const keyEnd = keyIdx >= 0 ? pc15.indexOf(keyEndMark, keyIdx) : -1;
        const bitsIdx = hy15.indexOf('\t\t\t// ' + srMarker15 + '：键是**完整 32 位**的保序映射');
        const bitsEndMark = '\t\t\t32,';
        const bitsEnd = bitsIdx >= 0 ? hy15.indexOf(bitsEndMark, bitsIdx) : -1;
        if (keyIdx < 0 || keyEnd < 0 || bitsIdx < 0 || bitsEnd < 0) {
            console.log('[FAIL] Patch 15 revert: markers not found');
            process.exitCode = 1;
        } else {
            pc15 = pc15.slice(0, keyIdx) +
                '\t\tsortKey = (u32(binWeights[bin].base + binWeights[bin].divider * binFrac) << 8u) | (projected.splatId & 255u);' +
                pc15.slice(keyEnd + keyEndMark.length);
            hy15 = hy15.slice(0, bitsIdx) + '\t\t\troundedNumBits + 8,' + hy15.slice(bitsEnd + bitsEndMark.length);
            fs.writeFileSync(projChunk15, pc15);
            fs.writeFileSync(hybrid15, hy15);
            console.log('[REVERTED] Patch 15 -> binned/quantized key (SPLATROOM_SORT_KEY=bin)');
        }
    } else if (srSortKeyMode === 'monotonic' && hasNew15) {
        console.log('[OK] Patch 15 already applied: order-preserving u32 depth key');
    } else if (srSortKeyMode === 'bin') {
        console.log('[OK] Patch 15 not applied (SPLATROOM_SORT_KEY=bin)');
    } else {
        const anchorQuant = '\t\tlet d = dist * uniforms.invRange * f32(uniforms.numBins);\n' +
            '\t\tlet binFloat = clamp(d, 0.0, f32(uniforms.numBins) - 0.001);\n' +
            '\t\tlet bin = u32(binFloat);\n' +
            '\t\tlet binFrac = binFloat - f32(bin);';
        const anchorKey = '\t\tsortKey = (u32(binWeights[bin].base + binWeights[bin].divider * binFrac) << 8u) | (projected.splatId & 255u);';
        const anchorBits = '\t\t\troundedNumBits + 8,';
        const okQ = pc15.includes(anchorQuant), okK = pc15.includes(anchorKey), okB = hy15.includes(anchorBits);
        if (!okQ || !okK || !okB) {
            console.log('[FAIL] Patch 15: anchors not found (quant=' + okQ + ' key=' + okK + ' bits=' + okB + ') - skipping');
            process.exitCode = 1;
        } else {
            pc15 = pc15.replace(anchorQuant,
                '\t\t// ' + srMarker15 + '：分箱量化已停用（保留变量声明以防其它 chunk 引用）。\n' +
                '\t\t// 旧写法把深度夹到 clamp(d, 0, numBins-0.001)，顶视共面时会撞上界、把深度信息抹掉。\n' +
                '\t\tlet d = dist * uniforms.invRange * f32(uniforms.numBins);\n' +
                '\t\tlet binFloat = clamp(d, 0.0, f32(uniforms.numBins) - 0.001);\n' +
                '\t\tlet bin = u32(binFloat);\n' +
                '\t\tlet binFrac = binFloat - f32(bin);');
            pc15 = pc15.replace(anchorKey,
                '\t\t// ' + srMarker15 + '：深度 -> 保序 u32（IEEE754 单调映射）。\n' +
                '\t\t//   • 不同 float 深度 ⇒ 不同键，并保持大小顺序 ⇒ 排序结果 = 真实前后关系；\n' +
                '\t\t//   • 不依赖 invRange / range（range=0 也不会除零、不会像分箱那样把噪声放大）；\n' +
                '\t\t//   • 没有 clamp 上界 ⇒ 顶视共面时不会把不同深度压成同一个键。\n' +
                '\t\t//   • 真并列 = 深度真值相等，本就无先后，不需要决胜位（Patch 13 的决胜位因此不再需要）。\n' +
                '\t\t// ⚠️ 前提：排序位宽必须是**完整 32**（见 gsplat-hybrid-renderer.js），改小 = 砍掉深度高位。\n' +
                '\t\tlet srDepth = max(dist, 0.0);\n' +
                '\t\tvar srKey = bitcast<u32>(srDepth);\n' +
                '\t\tif ((srKey & 0x80000000u) != 0u) { srKey = ~srKey; } else { srKey = srKey | 0x80000000u; }\n' +
                '\t\tsortKey = srKey;');
            hy15 = hy15.replace(anchorBits,
                '\t\t\t// ' + srMarker15 + '：键是**完整 32 位**的保序映射，位宽必须 = 32。\n' +
                '\t\t\t// 改小会砍掉深度的高位 ⇒ 重新引入"深度信息丢失"（顶视排序错的根因）。\n' +
                '\t\t\t32,');
            fs.writeFileSync(projChunk15, pc15);
            fs.writeFileSync(hybrid15, hy15);
            console.log('[APPLIED] Patch 15: order-preserving u32 depth key (sort bits = 32)');
        }
    }
}

// Patch 16（**升级前置补丁**，2026-11-19）：给 Patch 7 的复用键补「LOD 指纹」+ 复用自检
//
// 为什么（升到 playcanvas 2.22+ 前必须）：
//   2.22 起 `GSplatWorld.update()` 每帧都可能跑预算均衡（gsplat-world.js 的 `_enforceBudget`），
//   LOD 换层会改 work buffer 的内容。当前复用判据只靠 `worldState.version` /
//   `totalActiveSplats` / 缓冲对象身份 —— 按 2.22.1 源码，预算变动确实会让 `_updateWorldState()`
//   递增版本号（所以**理论上已经覆盖**）；但那是"靠上游实现细节"的间接保证。
//   一旦 2.23+ 把 LOD 选择改成"距离-only"，或某次重构只换内容不换版本号，
//   我们就会静默复用旧次序（表现为"移动时消失/错乱"，且极难与旧 bug 区分）。
//   ⇒ 把 LOD 指纹显式写进复用条件，并在"本该复用但指纹变了"时拒用 + 一次性告警。
//
// 指纹只用两个版本（2.21.3 / 2.22.1）都有的 worldState 字段：textureSize / totalIntervals /
// totalActiveSplats / boundsGroups.length。注意 hybrid renderer **没有** this.scene，
// 所以不要往这里塞 scene.gsplat.splatBudget（那是 undefined）。
//
// 依赖：Patch 7 已注入的文本。Patch 7 失配 ⇒ 本补丁也会明确报 FAIL（不会静默漏掉）。
const lodMarker16 = 'SplatRoom patch 16';
const patch16Enabled = process.env.SPLATROOM_PATCH16 !== '0';

if (!patch16Enabled) {
    console.log('[SKIP] Patch 16: disabled by SPLATROOM_PATCH16=0');
} else if (fs.existsSync(hybridPath)) {
    let hy16 = fs.readFileSync(hybridPath, 'utf8');
    if (hy16.includes(lodMarker16)) {
        console.log('[OK] Patch 16 already applied: LOD fingerprint in the reuse key + reuse self-check');
    } else {
        // 16a: 复用键加 srLod / srLodSame
        // ⚠️ 2.24.3：Patch 7 的 srReuse 现在带 `!srStoch` 前缀（stochastic 帧不参与复用），锚点随之更新。
        const reuseFrom16 = [
            '\t\tconst srReuse = !srStoch && !sortNeeded && !!this._srSortedIndices && !!worldState.sortedBefore &&',
            '\t\t\tworldState.version === world.currentVersion && this._srSortKey === srSortKey &&'
        ].join('\n');
        const reuseTo16 = [
            '\t\t// ' + lodMarker16 + '（升级前置）：把「LOD 指纹」显式写进复用条件。',
            '\t\t// 2.22 起预算均衡每帧都可能换层（改 work buffer 内容）；只比 worldState.version 是',
            '\t\t// "间接保证"，这里改成直接比对，配下方"本该复用却指纹变了"的自检告警。',
            '\t\tconst srLod = worldState.textureSize + ":" + worldState.totalIntervals + ":" +',
            '\t\t\tworldState.totalActiveSplats + ":" + worldState.boundsGroups.length;',
            '\t\tconst srLodSame = this._srLod === srLod;',
            '\t\tconst srReuse = !srStoch && !sortNeeded && !!this._srSortedIndices && !!worldState.sortedBefore &&',
            '\t\t\tworldState.version === world.currentVersion && this._srSortKey === srSortKey && srLodSame &&'
        ].join('\n');
        // 16b: 自检告警 + 复用统计钩子（挂在 srReuse 语句尾行之前）
        const bufFrom16 = '\t\t\tthis._srBuffer === world.workBuffer && this._srProjCache === this.projector.projCache;';
        const bufTo16 = [
            '\t\t\tthis._srBuffer === world.workBuffer && this._srProjCache === this.projector.projCache;',
            '\t\t// ' + lodMarker16 + '：自检 —— 本该复用（sortNeeded=false、版本与键全同）但 LOD 指纹变了：',
            '\t\t// 拒用 + 告警一次。有这条，"静默画旧次序"就变成看得见的一次警告。',
            '\t\tif (this._srLod !== undefined && !srLodSame && !sortNeeded &&',
            '\t\t\tworldState.version === world.currentVersion && this._srSortKey === srSortKey) {',
            '\t\t\tif (!this._srLodWarned) {',
            '\t\t\t\tthis._srLodWarned = true;',
            '\t\t\t\tconsole.warn("[SplatRoom patch 16] LOD fingerprint changed without a world version bump - reuse refused:", this._srLod, "->", srLod);',
            '\t\t\t}',
            '\t\t}',
            '\t\t// 探针钩子：`globalThis.__SPLATROOM_REUSE_STATS__ = {}` 后逐帧累加复用/全量次数。',
            '\t\tconst srDbg16 = typeof globalThis !== "undefined" ? globalThis.__SPLATROOM_REUSE_STATS__ : null;',
            '\t\tif (srDbg16) {',
            '\t\t\tsrDbg16.reuse = (srDbg16.reuse ?? 0) + (srReuse ? 1 : 0);',
            '\t\t\tsrDbg16.full = (srDbg16.full ?? 0) + (srReuse ? 0 : 1);',
            '\t\t\tsrDbg16.lod = srLod;',
            '\t\t\tsrDbg16.reuseRefused = (srDbg16.reuseRefused ?? 0) + (this._srLod !== undefined && !srLodSame && !sortNeeded ? 1 : 0);',
            '\t\t}'
        ].join('\n');
        // 16c: 把指纹写进缓存（与 _srSortKey 同寿命）
        const cacheFrom16 = '\t\tthis._srProjCache = this.projector.projCache;';
        const cacheTo16 = [
            '\t\tthis._srProjCache = this.projector.projCache;',
            '\t\tthis._srLod = srLod;'
        ].join('\n');
        const c16 = (s, n) => s.split(n).length - 1;
        const probs16 = [];
        if (c16(hy16, reuseFrom16) !== 1) probs16.push('reuse=' + c16(hy16, reuseFrom16));
        if (c16(hy16, bufFrom16) !== 1) probs16.push('buf=' + c16(hy16, bufFrom16));
        if (c16(hy16, cacheFrom16) !== 1) probs16.push('cache=' + c16(hy16, cacheFrom16));
        if (probs16.length) {
            console.log('[FAIL] Patch 16: anchors not unique/missing (' + probs16.join(' ') + ') - LOD fingerprint NOT added');
            process.exitCode = 1;
        } else {
            hy16 = hy16.replace(reuseFrom16, reuseTo16).replace(bufFrom16, bufTo16).replace(cacheFrom16, cacheTo16);
            fs.writeFileSync(hybridPath, hy16);
            console.log('[APPLIED] Patch 16: LOD fingerprint in the reuse key + reuse self-check');
        }
    }
} else {
    console.log('[SKIP] Patch 16: hybrid renderer not found');
}

// Patch 17（**正确性补丁**，2026-12-15）：unified 的 pcId 写「源行号」，不是 placementId。
//
// 症状：WebGPU 默认（unified）通路上，表面拾取/框选与画面上的环、高斯不一致。
// 根因：引擎的 copyToWorkbuffer 把 `uId`（= placementId，按元素）写进 pcId 流，于是
// 同一 placement 的所有高斯在 id pass 里都是同一个值；engine 的 pick 材质再把
// `vPickId` 写进颜色，无法逐高斯拾取。copy 着色器里本来就有每高斯的 `originalIndex`
// （= work buffer 的源行号），把它写入 pcId 即可让 GPU id pick 真正按高斯行号工作。
// 对应 `enableUnifiedGpuIdPicking` 的 pcId 路径；`picker.ts` 再按引擎 WGSL
// `encodePickOutput` 的字节序解码。SplatRoom patch 17。
const copyWgslPath = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'frag', 'gsplatCopyToWorkbuffer.js');
const copyGlslPath = path.join(pcRoot, 'scene', 'shader-lib', 'glsl', 'chunks', 'gsplat', 'frag', 'gsplatCopyToWorkbuffer.js');
const patch17 = (file, from, to) => {
    if (!fs.existsSync(file)) {
        console.log('[SKIP] Patch 17: ' + file + ' not found');
        return;
    }
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes(to)) {
        console.log('[OK] Patch 17 already applied: ' + path.basename(file) + ' writes originalIndex to pcId');
        return;
    }
    if (!content.includes(from)) {
        console.log('[FAIL] Patch 17: anchor not found in ' + path.basename(file));
        process.exitCode = 1;
        return;
    }
    fs.writeFileSync(file, content.replace(from, to));
    console.log('[APPLIED] Patch 17: ' + path.basename(file) + ' writes originalIndex to pcId');
};
patch17(
    copyWgslPath,
    'writePcId(vec4u(uniform.uId, 0u, 0u, 0u));',
    'writePcId(vec4u(originalIndex, 0u, 0u, 0u));'
);
patch17(
    copyGlslPath,
    'writePcId(uvec4(uId, 0u, 0u, 0u));',
    'writePcId(uvec4(originalIndex, 0u, 0u, 0u));'
);

// Patch 18（**所见即所点**，2026-12-15）：id pick 使用**完整高斯足迹**，不按 alphaClip 收缩。
//
// 引擎的 pick 材质（unified 的 GSplatHybridRenderer._pickMaterial）沿用了正常前向绘制的
// vertex/fragment alphaClip：alpha 低于阈值的碎片被 discard，quad 还会按 alphaClip 收缩。
// SplatRoom 的环模式却故意画**完整足迹**（见 unified-shaders.ts 的环模式注释），于是出现
// "看得见的环点不中 / 框在内圆里才选得中"的系统性不一致。SuperSplat 的 id pass 语义是：
// 只按 radius > 1 丢弃，没有 alpha 阈值，投影时仍只保留正常投影器会画的高斯。
// 这里只改**非 depth pick** 的材质 alphaClip（投影阶段传进来的 cull 值不变，所以不会凭空
// 多出正常画面里没有的高斯）；depth pass 保持原值，避免影响取景/对焦。
const renderPassPickerPath = path.join(pcRoot, 'framework', 'graphics', 'render-pass-picker.js');
if (!fs.existsSync(renderPassPickerPath)) {
    console.log('[SKIP] Patch 18: render-pass-picker.js not found');
} else {
    const rp = fs.readFileSync(renderPassPickerPath, 'utf8');
    const marker18 = 'SplatRoom patch 18';
    const anchor18 = '\t\t\t\tif (pickMI) {\n\t\t\t\t\tthis._pickMeshInstances.set(i, pickMI);';
    if (rp.includes(marker18)) {
        console.log('[OK] Patch 18 already applied: id pick keeps the full footprint');
    } else if (!rp.includes(anchor18)) {
        console.log('[FAIL] Patch 18: anchor not found - id pick alphaClip NOT relaxed');
        process.exitCode = 1;
    } else {
        const replacement18 = [
            '\t\t\t\tif (pickMI) {',
            '\t\t\t\t\t// ' + marker18 + ': id pick 用完整足迹（无 alpha 阈值，quad 不收缩）；',
            '\t\t\t\t\t// depth pick 仍按投影阶段的 alphaClip，避免影响取景/对焦。',
            '\t\t\t\t\tif (!this.depth && pickMI.material?.setParameter) {',
            '\t\t\t\t\t\tpickMI.material.setParameter("alphaClip", 1e-6);',
            '\t\t\t\t\t\tpickMI.material.setParameter("alphaClipForward", 1e-6);',
            '\t\t\t\t\t}',
            '\t\t\t\t\tthis._pickMeshInstances.set(i, pickMI);'
        ].join('\n');
        fs.writeFileSync(renderPassPickerPath, rp.replace(anchor18, replacement18));
        console.log('[APPLIED] Patch 18: id pick keeps the full footprint');
    }
}

// Patch 19（**隐藏/删除的高斯不能挡路**，2026-12-15）：id pick 读取 SplatRoom 的逐点状态。
//
// 引擎的 pick 材质不认识 SplatRoom 的 state 贴图。SplatRoom 的「隐藏」= locked 位（+ 已删除位
// 在 showDeleted 关闭时）只是前向/环着色里被压暗或裁掉；id pass 仍会把它们当不透明几何画进去，
// 于是隐藏点仍然遮住后面的可见点（点前一个隐藏点，捡到隐藏 id 或直接落空），与画面不一致。
// SuperSplat 的 pick 明确跳过 locked 的行。这里给引擎 pick 材质加一个可选的 SR_STATE_PICK 分支：
// 顶点按 projCache 的源行号（Patch 3 的 word 8）读 SplatRoom 的状态贴图，命中 skipMask
// 或与 pickOp 不符就丢弃。
// 状态贴图/宽度/skipMask 由 SplatRoom 在每次 unified id pass 前写入 __SPLATROOM_PICK_STATE__；
// 不设置时引擎行为不变。仅 WGSL（unified 只跑 WebGPU）。
const hybridVertWgslPath = path.join(pcRoot, 'scene', 'shader-lib', 'wgsl', 'chunks', 'gsplat', 'vert', 'gsplatHybrid.js');
if (fs.existsSync(renderPassPickerPath)) {
    const rp19 = fs.readFileSync(renderPassPickerPath, 'utf8');
    const marker19 = 'SplatRoom patch 19';
    const anchor19 = [
        '\t\t\t\t\tif (!this.depth && pickMI.material?.setParameter) {',
        '\t\t\t\t\t\tpickMI.material.setParameter("alphaClip", 1e-6);',
        '\t\t\t\t\t\tpickMI.material.setParameter("alphaClipForward", 1e-6);',
        '\t\t\t\t\t}',
        '\t\t\t\t\tthis._pickMeshInstances.set(i, pickMI);'
    ].join('\n');
    if (rp19.includes(marker19)) {
        console.log('[OK] Patch 19 already applied: id pick skips hidden/deleted rows');
    } else if (!rp19.includes(anchor19)) {
        console.log('[FAIL] Patch 19: RenderPassPicker anchor not found - state-aware pick NOT wired');
        process.exitCode = 1;
    } else {
        const replacement19 = [
            '\t\t\t\t\tif (!this.depth && pickMI.material?.setParameter) {',
            '\t\t\t\t\t\tpickMI.material.setParameter("alphaClip", 1e-6);',
            '\t\t\t\t\t\tpickMI.material.setParameter("alphaClipForward", 1e-6);',
            '\t\t\t\t\t}',
            '\t\t\t\t\t// ' + marker19 + ': SplatRoom 的 state 贴图（隐藏/删除位）参与 id pick。',
            '\t\t\t\t\tconst srPickState = globalThis.__SPLATROOM_PICK_STATE__;',
            '\t\t\t\t\tif (!this.depth && srPickState?.texture && pickMI.material?.setDefine) {',
            '\t\t\t\t\t\tconst srPickMaterial = pickMI.material;',
            '\t\t\t\t\t\tif (!srPickMaterial.getDefine("SR_STATE_PICK")) {',
            '\t\t\t\t\t\t\tsrPickMaterial.setDefine("SR_STATE_PICK", true);',
            '\t\t\t\t\t\t\tsrPickMaterial.update();',
            '\t\t\t\t\t\t}',
            '\t\t\t\t\t\tsrPickMaterial.setParameter("srStateTex", srPickState.texture);',
            '\t\t\t\t\t\tsrPickMaterial.setParameter("srStateW", srPickState.width);',
            '\t\t\t\t\t\tsrPickMaterial.setParameter("srPickSkipMask", srPickState.skipMask);',
            '\t\t\t\t\t\tsrPickMaterial.setParameter("srPickOp", srPickState.pickOp);',
            '\t\t\t\t\t}',
            '\t\t\t\t\tthis._pickMeshInstances.set(i, pickMI);'
        ].join('\n');
        fs.writeFileSync(renderPassPickerPath, rp19.replace(anchor19, replacement19));
        console.log('[APPLIED] Patch 19: id pick skips hidden/deleted rows');
    }
} else {
    console.log('[SKIP] Patch 19: render-pass-picker.js not found');
}

if (!fs.existsSync(hybridVertWgslPath)) {
    console.log('[SKIP] Patch 19: gsplatHybrid.js WGSL not found');
} else {
    let hy19 = fs.readFileSync(hybridVertWgslPath, 'utf8');
    if (hy19.includes('srPickSkipMask')) {
        console.log('[OK] Patch 19 already applied: gsplatHybrid vertex reads SplatRoom state');
    } else {
        const declBefore = 'var<storage, read> sortedIndices: array<u32>;';
        const declAfter = [
            '#ifdef SR_STATE_PICK',
            '\tvar srStateTex: texture_2d<f32>;',
            '\tuniform srStateW: f32;',
            '\tuniform srPickSkipMask: u32;',
            '\tuniform srPickOp: u32;',
            '#endif',
            declBefore
        ].join('\n');
        const baseBefore = '\tlet base = cacheIdx * {CACHE_STRIDE}u;';
        const baseAfter = [
            baseBefore,
            '\t#ifdef SR_STATE_PICK',
            '\t\tlet srStateWidth = u32(max(uniform.srStateW, 1.0));',
            '\t\tlet srSourceRow = projCache[base + 8u];',
            '\t\tlet srStateValue = u32(',
            '\t\t\ttextureLoad(',
            '\t\t\t\tsrStateTex,',
            '\t\t\t\tvec2i(i32(srSourceRow % srStateWidth), i32(srSourceRow / srStateWidth)),',
            '\t\t\t\t0',
            '\t\t\t).r * 255.0 + 0.5',
            '\t\t) & 7u;',
            '\t\tif ((srStateValue & uniform.srPickSkipMask) != 0u ||',
            '\t\t\t(uniform.srPickOp == 0u && (srStateValue & 1u) != 0u) ||',
            '\t\t\t(uniform.srPickOp == 1u && (srStateValue & 1u) == 0u)) {',
            '\t\t\toutput.position = discardVec;',
            '\t\t\treturn output;',
            '\t\t}',
            '\t#endif'
        ].join('\n');
        if (!hy19.includes(declBefore) || !hy19.includes(baseBefore)) {
            console.log('[FAIL] Patch 19: gsplatHybrid.js anchors not found - state-aware pick shader NOT patched');
            process.exitCode = 1;
        } else {
            hy19 = hy19.replace(declBefore, declAfter).replace(baseBefore, baseAfter);
            fs.writeFileSync(hybridVertWgslPath, hy19);
            console.log('[APPLIED] Patch 19: gsplatHybrid vertex reads SplatRoom state');
        }
    }
}

// Patch 20（**显示正确性**，2026-12-15）：拾取投影之后必须让正常帧重新投影。
//
// 根因：引擎的拾取 pass 会在**同一个** `projector.projCache` 上以 pick 布局重新投影
// （word 6 从 "颜色 rg" 变成 pcId，word 7 从 "蓝/alpha" 变成 "0/alpha"）。
// SplatRoom patch 7/16 为了省掉 20M 模型每帧的投影+排序，会在相机、世界、LOD 指纹都没变时
// 复用上一次正常投影。但这份复用缓存在一次 GPU id 拾取之后仍然有效 ⇒ 下一帧正常绘制
// 直接拿 pick 布局的 projCache 当颜色缓冲：
//   · 未选中的高斯颜色被改成 pcId 的低位（实测灰色模型整屏变黄/3M 真机整屏泛红）；
//   · 选中高斯因为 selectedClr 完全覆盖颜色，反而还是正常黄色；
//   · 直到用户再动一下相机让复用键失效、触发重新投影，颜色才恢复。
// 这与选择逻辑无关，但只在启用 GPU id 拾取的表面选择（X-Ray 关）后出现。
// 修法：进入 `preparePickingView` 时清掉正常帧的复用缓存，让拾取后的下一帧一定重新投影。
// 性能代价只有每次拾取后多一次正常投影，不影响持续浏览帧。
if (!fs.existsSync(hybridPath)) {
    console.log('[SKIP] Patch 20: gsplat-hybrid-renderer.js not found');
} else {
    const hr20 = fs.readFileSync(hybridPath, 'utf8');
    if (hr20.includes('SplatRoom patch 20')) {
        console.log('[OK] Patch 20 already applied: pick invalidates normal projection reuse');
    } else {
        const anchor20 = [
            '\tpreparePickingView(world, worldState, pickParams) {',
            '\t\tconst sortedIndices = this.sortAndProjectForCamera('
        ].join('\n');
        const replacement20 = [
            '\tpreparePickingView(world, worldState, pickParams) {',
            '\t\t// SplatRoom patch 20: 拾取投影会把共享的 projector.projCache 改写成 pick 布局',
            '\t\t// （word 6 = pcId，word 7 的蓝通道 = 0）。紧随其后的正常帧如果按 Patch 7 的复用键',
            '\t\t// 跳过重新投影，就会拿这份 pick 布局当颜色缓冲用 ⇒ 未选中的高斯整体变色',
            '\t\t// （3M 真机框选后整屏泛红；必须动一下相机让复用失效才恢复）。',
            '\t\t// 在拾取投影前清掉正常帧缓存，保证下一帧正常渲染一定重新投影。',
            '\t\tthis._srSortedIndices = null;',
            '\t\tthis._srSortKey = null;',
            '\t\tconst sortedIndices = this.sortAndProjectForCamera('
        ].join('\n');
        if (!hr20.includes(anchor20)) {
            console.log('[FAIL] Patch 20: preparePickingView anchor not found - projection reuse NOT invalidated');
            process.exitCode = 1;
        } else {
            fs.writeFileSync(hybridPath, hr20.replace(anchor20, replacement20));
            console.log('[APPLIED] Patch 20: pick invalidates normal projection reuse');
        }
    }
}

console.log('[SplatRoom] Patches complete.');
