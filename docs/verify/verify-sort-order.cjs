// 排序正确性回归套件（2026-10-13）
//
// ── 为什么需要它 ────────────────────────────────────────────────────────────
// 排序错是**静默**的：画面不会报错、不会变黑，只是"远处的高斯压住了近处的"。
// 而且它只在特定几何下出现（相机视线垂直于一片共面高斯，也就是用户说的"顶视图"），
// 常规冒烟测试根本照不到。这个项目已经因为"看着没问题"放过它不止一次。
//
// ── 它测什么 ────────────────────────────────────────────────────────────────
// 夹具：100 万个**严格共面**（y=0）的冷蓝高斯 + 20 万个另一层（暖红），
//       两层都不透明、在屏幕上完全重叠 —— 于是"谁压住谁"只能由排序决定。
// 判据：逐仰角检查画面主色是否等于**几何上更近**的那一层。
//
// ── 两个必须知道的坑（都踩过，写在这里免得再踩）──────────────────────────────
//   1. **导入时 Y 轴翻转**：CLI 里写 y=-3 的层，进应用变成 y=+3（在地板**上方**）。
//      所以"相机在上方 ⇒ 红的更近"，按 PLY 坐标推会得出相反结论，把对的判成错的。
//   2. 判据**不依赖**引擎内部钩子（WebGL2 走主线、没有 unified 钩子），
//      只用"相机 y 的符号"+"画面主色" ⇒ 两条渲染通路都能用同一套判据。
//
// ── 什么时候必须跑 ──────────────────────────────────────────────────────────
// 任何触及这些地方的改动：**排序键构造**、排序位宽、projCache/sortKeys 布局、
// 距离范围（minDist/maxDist）、投影器、radix sort、导入期的坐标变换。
//
// usage: node docs/verify/verify-sort-order.cjs "<baseUrl>" [--gpu=webgpu|webgl2|both] [--under-y=-3]
//        退出码 0 = PASS，1 = FAIL
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require(path.join(__dirname, 'lib', 'browser.cjs'));

const arg = (n, d) => { const h = process.argv.slice(2).find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const BASE = process.argv[2] || 'http://localhost:3621';
const GPU = arg('gpu', 'both');
const UNDER_Y_PLY = parseFloat(arg('under-y', '-3'));
const REPO = path.resolve(__dirname, '..', '..');
const DIST = path.join(REPO, 'dist');
const MODEL = 'sort-regress-coplanar.ply';
const W = 480, H = 270;
const ELEVS = [90, 60, 30, -30, -60, -90];   // 不含 0：侧视两层左右分离，颜色本就各半
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// 为什么把花括号全部剥掉：sweep 运行器（_tmp/run-sweep.cjs）从 stdout 的**第一个 `{`** 起
// 整段做 JSON.parse 来判定 PASS/FAIL。套件中途一旦打印任何含花括号的内容（夹具信息、pageerror
// 原文），解析就会失败 ⇒ 被误判成 CRASH。所以：人类可读行一律无花括号，末尾只留一个 JSON 摘要。
const log = (m) => console.log(String(m).replace(/[{}]/g, ''));

const checks = [];

// 夹具：没有就现造（100 万共面 + 20 万异层）
function ensureFixture() {
    const dst = path.join(DIST, MODEL);
    if (fs.existsSync(dst)) return dst;
    const gen = path.join(__dirname, '..', 'probes', 'gen-coplanar-floor-ply.cjs');
    const tmp = path.join(REPO, '_tmp', MODEL);
    log('[fixture] 生成共面夹具 …');
    // 捕获生成器的 stdout（它会打印一段 JSON）—— 直接 inherit 会让运行器在第一个花括号处误判
    const genOut = execFileSync(process.execPath, [gen, `--out=${tmp}`, '--floor=1000000', '--under=200000',
        '--extent=25', '--scale=0.6', `--under-y=${UNDER_Y_PLY}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    let pts = null;
    try { pts = JSON.parse(genOut.trim().split('\n').pop()).points; } catch (e) { /* 摘要不可解析也不影响判据 */ }
    log(`[fixture] 就绪：${pts === null ? '点数未知' : pts + ' 个高斯'}，已复制到 dist/${MODEL}`);
    fs.copyFileSync(tmp, dst);
    return dst;
}

async function runOne(browser, gpu, underYApp) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    page.on('pageerror', e => log(`  [${gpu}] pageerror: ` + String(e).slice(0, 140)));
    await page.goto(`${BASE}/?gpu=${gpu}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction('!!window.scene', { timeout: 120000 });
    await sleep(1500);
    await page.evaluate(() => {
        globalThis.__SPLATROOM_TIER_LOD__ = false;
        globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
        globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
        globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false;
        globalThis.__SPLATROOM_IMPORT_FULL__ = true;   // 不抽稀 ⇒ 两层数量稳定
    });
    await page.evaluate((m) => {
        fetch('./' + m).then(r => r.arrayBuffer())
            .then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]))
            .catch(() => { });
    }, MODEL);
    {
        const t0 = Date.now(); let n = 0;
        while (Date.now() - t0 < 300000) { await sleep(2000); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; }
        if (!n) { await page.close(); return { gpu, rows: [], err: '模型未加载' }; }
    }
    await sleep(8000);

    const rows = await page.evaluate(async (o) => {
        const scene = window.scene, cam = scene.camera;
        const grab = async () => {
            const d = await scene.events.invoke('render.offscreen', o.w, o.h);
            const p = new Uint8ClampedArray(d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d);
            let lit = 0, red = 0, blue = 0;
            for (let i = 0; i < o.w * o.h; i++) {
                const q = i * 4, r = p[q], g = p[q + 1], b = p[q + 2];
                if (r + g + b > 24) { lit++; if (r > b + 12) red++; else if (b > r + 12) blue++; }
            }
            return { lit: +(lit / (o.w * o.h) * 100).toFixed(1), red: +(red / Math.max(1, lit) * 100).toFixed(1), blue: +(blue / Math.max(1, lit) * 100).toFixed(1) };
        };
        // 相机世界 y：不同版本挂法不一样，逐个试；拿不到就返回 null（调用方会判 FAIL，
        // 绝不静默退化成某个默认值 —— 那正是"把错的判成对"的典型来源）。
        const camY = () => {
            const tries = [
                () => cam.mainCamera && cam.mainCamera.getPosition(),
                () => (typeof cam.getPosition === 'function') && cam.getPosition(),
                () => cam.entity && cam.entity.getPosition(),
                () => scene.cameraEntity && scene.cameraEntity.getPosition(),
                () => {
                    let r = null;
                    try {
                        scene.app.root.forEach(n => { if (!r && n.camera) r = n.getPosition(); });
                    } catch (e3) { /* ignore */ }
                    return r;
                }
            ];
            for (const t of tries) {
                try { const p = t(); if (p && typeof p.y === 'number') return +p.y.toFixed(2); } catch (e4) { /* ignore */ }
            }
            return null;
        };
        const out = [];
        for (const elev of o.elevs) {
            if (typeof cam.setAzimElev === 'function') cam.setAzimElev(0, elev);
            else { cam.azim = 0; cam.elevation = elev; }
            cam.ortho = false; cam.onUpdate(0); scene.forceRender = true;
            await new Promise(r => setTimeout(r, 2200));
            out.push({ elev, camY: camY(), img: await grab() });
        }
        return out;
    }, { w: W, h: H, elevs: ELEVS });
    await page.close();

    // 判据：相机在上方 ⇒ 应用内 y=+3 那层（红）更近 ⇒ 应 red；相机在下方 ⇒ 蓝层更近 ⇒ 应 blue
    const judged = rows.map(r => {
        if (r.camY === null) return { ...r, want: 'n/a', got: r.img.red > r.img.blue ? 'red' : 'blue', ok: false };
        const want = r.camY > 0 ? 'red' : 'blue';   // 相机在上方 ⇒ 应用内 y=+3 那层（红）更近
        const got = r.img.red > r.img.blue ? 'red' : 'blue';
        const pure = Math.max(r.img.red, r.img.blue) > 90;
        return { ...r, want, got, ok: want === got && pure };
    });
    return { gpu, rows: judged, err: null };
}

(async () => {
    ensureFixture();
    const gpus = GPU === 'both' ? ['webgpu', 'webgl2'] : [GPU];
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    let failed = 0;
    try {
        for (const gpu of gpus) {
            const r = await runOne(browser, gpu, -UNDER_Y_PLY);
            log(`\n[${gpu}] ${r.err ? 'ERR: ' + r.err : ''}`);
            for (const row of r.rows) {
                log(`  elev=${String(row.elev).padStart(4)} camY=${String(row.camY).padStart(7)} ` +
                    `lit=${String(row.img.lit).padStart(5)}% red=${String(row.img.red).padStart(5)}% blue=${String(row.img.blue).padStart(5)}% ` +
                    `| 期望=${row.want} 实际=${row.got} ${row.ok ? 'OK' : '✗'}`);
                checks.push({ name: `${gpu} elev=${row.elev} 期望=${row.want} 实际=${row.got}`, pass: !!row.ok });
                if (!row.ok) failed++;
            }
            if (r.err) { checks.push({ name: `${gpu} 模型加载`, pass: false }); failed++; }
        }
    } catch (e) {
        log('FATAL ' + String(e).slice(0, 400));
        checks.push({ name: 'suite 执行', pass: false });
        failed++;
    } finally {
        await browser.close();
    }
    log('\n' + (failed ? `✗ FAIL（${failed} 项）` : '✓ PASS：所有角度的排序方向正确且画面纯净'));
    log('判据：共面夹具两层完全重叠 ⇒ 画面主色必须等于几何上更近的一层。');
    // 末尾唯一的 JSON 摘要（供 sweep 运行器判定状态；这一行之后不得再输出任何内容）
    console.log(JSON.stringify({ suite: 'verify-sort-order', gpu: GPU, failed, total: checks.length, skipped: false, checks }));
    process.exit(failed ? 1 : 0);
})();
