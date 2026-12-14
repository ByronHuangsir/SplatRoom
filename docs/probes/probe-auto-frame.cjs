// 导入后自动取景半径探针
//
// 目的：把"导入后相机停在多远"从感受变成数字。
//   2026-10-14 结案（docs/色调偏暗结案-取景差异而非管线-2026-10-14.md）：
//   "偏暗"真因是取景距离——我们导入后自动 focus 到密集区半径（该模型 5.68），
//   SuperSplat 相机不动（1.48）⇒ 我们看全景、黑背景多 ⇒ 观感偏暗。
//   本探针在同一模型上把几个候选距离都渲染一遍，用**画面中心区分位**衡量"满屏程度"，
//   先量后改，改完再跑一次对照。
//
// usage: node docs/probes/probe-auto-frame.cjs [model] [--shotDir=_tmp] [--ss=0|1]
//
// 判据（越小越"全景/偏暗"，越大越"满屏/贴 SS"）：
//   litPct  画面中心区亮像素占比（背景是纯黑 ⇒ 直接反映模型占屏面积）
//   mean    中心区平均亮度
//   p50/p75 中心区分位

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (s) => { console.log(s); };
const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };

const MODEL = process.argv[2] || 'realsub.ply';
const SHOT_DIR = arg('shotDir', '_tmp');
const DO_SS = arg('ss', '0') === '1';
// --url= 可以带 URL 逃生门（?autoframe=off / ?autoframe=0.35）；--only=1 只跑默认取景（跳过候选扫描）
const APP_URL = arg('url', 'http://localhost:3621/?gpu=webgpu');
const ONLY_DEFAULT = arg('only', '0') === '1';
const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';

// 中心区（x 25%~75%, y 15%~85%）：避开两侧 UI
const analyze = (pngPath) => {
    const img = decodePng(fs.readFileSync(pngPath));
    const { width: w, height: h, channels: ch, data } = img;
    const x0 = Math.floor(w * 0.25), x1 = Math.floor(w * 0.75);
    const y0 = Math.floor(h * 0.15), y1 = Math.floor(h * 0.85);
    const lums = [];
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const o = (y * w + x) * ch;
            lums.push(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
        }
    }
    lums.sort((a, b) => a - b);
    const q = (p) => +lums[Math.min(lums.length - 1, Math.floor(lums.length * p))].toFixed(1);
    const mean = +(lums.reduce((a, v) => a + v, 0) / lums.length).toFixed(1);
    const lit = lums.filter(v => v > 20).length;
    return {
        mean,
        litPct: +(lit / lums.length * 100).toFixed(1),
        p25: q(0.25), p50: q(0.50), p75: q(0.75), p90: q(0.90)
    };
};

const shot = async (page, name) => {
    const rect = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
    });
    const p = path.join(ROOT, SHOT_DIR, `frame-${name}.png`);
    await page.screenshot({ path: p, clip: rect || undefined });
    return p;
};

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 600000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
               '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });

    try {
        // ===================== SplatRoom =====================
        step('=========== SplatRoom (localhost:3621) ===========');
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const errs = [];
        page.on('pageerror', (e) => errs.push(String(e).slice(0, 150)));

        await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2500);
        await page.evaluate(() => {
            try {
                globalThis.__SPLATROOM_TIER_LOD__ = false;
                globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
                globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
            } catch (e) {}
        });

        // 导入（页面内 fetch，避免大 buffer 走 CDP 序列化超时）
        await page.evaluate(async (m) => {
            const buf = await fetch('./' + m).then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await sleep(14000);

        // 关网格（网格线穿过中心会污染分位统计）
        await page.evaluate(() => {
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { window.scene.events.fire('grid.setPlanes', []); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });
        await sleep(1500);

        // ---- 1. 导入后的默认取景（未改动）----
        const base = await page.evaluate(() => {
            const scene = window.scene;
            const cam = scene.camera;
            const els = [];
            scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined) || els[0];
            const c = cam.mainCamera || cam.camera;
            const node = c.node || c.entity || c;
            const pos = c.getPosition ? c.getPosition() : node.getPosition();
            const fpv = cam.focalPoint;
            const fp = fpv ? [fpv.x, fpv.y, fpv.z] : null;
            const dist = fp ? Math.hypot(pos.x - fp[0], pos.y - fp[1], pos.z - fp[2]) : null;
            const r = (fn, ...a) => { try { return splat[fn](...a); } catch (e) { return 'ERR:' + String(e).slice(0, 60); } };
            return {
                numSplats: splat ? splat.numSplats : null,
                focalPoint: fp ? fp.map(v => +v.toFixed(3)) : null,
                splatFocalPoint: (() => { const v = r('focalPoint'); return v && v.x !== undefined ? [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)] : v; })(),
                framingRadius: r('framingRadius'),
                conc60: r('concentrationRadius', 0.6),
                conc50: r('concentrationRadius', 0.5),
                conc80: r('concentrationRadius', 0.8),
                worldDist: dist ? +dist.toFixed(3) : null,
                sceneRadius: cam.sceneRadius ? +cam.sceneRadius.toFixed(3) : null,
                fov: (c.camera ? c.camera : c).fov
            };
        });
        step('\n--- 1. 导入后默认取景（当前实现）---');
        step('  ' + JSON.stringify(base));

        const p0 = await shot(page, 'A-current');
        const a0 = analyze(p0);
        step(`  A 当前默认      dist=${base.worldDist}  ${JSON.stringify(a0)}`);

        // ---- 2. 候选距离扫描 ----
        // focus({radius}) 的语义：radius == 相机到焦点的世界距离（camera.ts:1051）
        const fpArr = base.splatFocalPoint && Array.isArray(base.splatFocalPoint) ? base.splatFocalPoint : base.focalPoint;
        const fits = (R) => {
            // 与 editor.ts:589 fitDistanceForRadius 同一套算法（把半径 R 的球装进画面）
            const fov = base.fov || 75;
            const aspect = 1280 / 800;
            const tanLarge = Math.tan(Math.max(fov, 1e-4) * Math.PI / 180 * 0.5);
            const tanTight = aspect >= 1 ? tanLarge / aspect : tanLarge * aspect;
            return R / Math.max(Math.sin(Math.atan(tanTight)), 1e-4) * 1.05;
        };
        if (ONLY_DEFAULT) {
            step('\n（--only=1：跳过候选扫描）');
            await page.close();
            if (DO_SS) step('\n（--only=1 与 --ss 不兼容，已跳过 SS 参照）');
            return;
        }
        const cands = [
            { key: 'B', name: 'conc60 ×1.0', d: base.conc60 },
            { key: 'C', name: 'conc60 ×0.5', d: base.conc60 * 0.5 },
            { key: 'D', name: 'conc60 ×0.75', d: base.conc60 * 0.75 },
            { key: 'E', name: 'fit(conc60)', d: fits(base.conc60) },
            { key: 'F', name: 'fit(conc60)×0.6', d: fits(base.conc60) * 0.6 },
            { key: 'G', name: 'framingRadius×0.5', d: base.framingRadius * 0.5 }
        ];

        step('\n--- 2. 候选距离扫描（同一焦点/同一方位角 elev=-15）---');
        const rows = [];
        for (const c of cands) {
            if (!Number.isFinite(c.d) || c.d <= 0) { step(`  ${c.key} ${c.name}: 跳过（半径不可用 ${c.d}）`); continue; }
            await page.evaluate(async (f, d) => {
                const cam = window.scene.camera;
                // cam.focalPoint 返回的是真的 Vec3 实例（camera.ts:261），直接改它的分量，
                // 免得在页面里找 Vec3 构造器
                const fp = cam.focalPoint;
                fp.set(f[0], f[1], f[2]);
                cam.focus({ focalPoint: fp, radius: d, speed: 0 });
                cam.setAzimElev(0, -15, 0);
                if (typeof cam.onUpdate === 'function') cam.onUpdate(0);
                await new Promise(r => setTimeout(r, 900));
            }, fpArr, c.d);
            await sleep(1800);
            const real = await page.evaluate(() => {
                const cam = window.scene.camera;
                const c = cam.mainCamera || cam.camera;
                const node = c.node || c.entity || c;
                const pos = c.getPosition ? c.getPosition() : node.getPosition();
                const fpv = cam.focalPoint; const fp = [fpv.x, fpv.y, fpv.z];
                return +Math.hypot(pos.x - fp[0], pos.y - fp[1], pos.z - fp[2]).toFixed(3);
            });
            const pth = await shot(page, `${c.key}-${c.name.replace(/[^\w]/g, '')}`);
            const a = analyze(pth);
            rows.push({ ...c, realDist: real, ...a });
            step(`  ${c.key} ${c.name.padEnd(16)} 目标=${c.d.toFixed(2)} 实际=${real}  ${JSON.stringify(a)}`);
        }
        if (errs.length) step('  pageerrors: ' + errs.slice(0, 3).join(' | '));
        await page.close();

        // ===================== SuperSplat 参照 =====================
        if (DO_SS) {
            step('\n=========== SuperSplat 3.3.0 (localhost:61734) ===========');
            const p2 = await browser.newPage();
            await p2.setViewport({ width: 1280, height: 800 });
            await p2.goto('http://localhost:61734/', { waitUntil: 'domcontentloaded', timeout: 120000 });
            await p2.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(2500);
            await p2.evaluate(async (m) => {
                const buf = await fetch('./' + m).then(r => r.arrayBuffer());
                await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
            }, MODEL);
            await sleep(14000);
            await p2.evaluate(() => {
                try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
                try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
            });
            await sleep(1500);
            const ssBase = await p2.evaluate(() => {
                const cam = window.scene.camera;
                const c = cam.mainCamera || cam.camera;
                const node = c.node || c.entity || c;
                const pos = c.getPosition ? c.getPosition() : node.getPosition();
                const fpv = cam.focalPoint; const fp = fpv ? [fpv.x, fpv.y, fpv.z] : [0, 0, 0];
                return {
                    focalPoint: fp.map(v => +v.toFixed(3)),
                    pos: [+pos.x.toFixed(2), +pos.y.toFixed(2), +pos.z.toFixed(2)],
                    dist: +Math.hypot(pos.x - fp[0], pos.y - fp[1], pos.z - fp[2]).toFixed(3),
                    fov: (c.camera ? c.camera : c).fov
                };
            });
            step('  ' + JSON.stringify(ssBase));
            const pth = await shot(p2, 'SS-default');
            step(`  SS 默认视图    dist=${ssBase.dist}  ${JSON.stringify(analyze(pth))}`);
            await p2.close();
        }

        step('\n--- 汇总 ---');
        step(`  A 当前默认      ${JSON.stringify(a0)}`);
        rows.forEach(r => step(`  ${r.key} ${r.name.padEnd(16)} d=${r.realDist}  ${JSON.stringify({ mean: r.mean, litPct: r.litPct, p50: r.p50, p75: r.p75 })}`));
    } catch (e) {
        step('FATAL: ' + String(e).slice(0, 500));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
