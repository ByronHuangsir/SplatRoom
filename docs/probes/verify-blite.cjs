// B-lite 终验：定位"看得见（亮度 > 30）但 12px 内无高斯中心"的像素 = A 档必落空的可见内容，
// 逐个 select.point —— 修复前这些必然 0 命中，修复后应由 covering-splat fallback 接住。
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const fs = require('fs');
const path = require('path');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const FOCUS_RADIUS = parseFloat(process.argv.find(a => a.startsWith('--focus='))?.slice(8) ?? '') || null;

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const logs = [];
        page.on('console', (msg) => { if (msg.text().includes('fallback')) logs.push(msg.text()); });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_BROWSE_BUDGET__ = false; } catch (e) {}
            try { globalThis.__SPLATROOM_TIER_LOD__ = false; } catch (e) {}
            try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
            try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
        });
        await page.evaluate(async () => {
            const buf = await fetch('./splat_38000.ply').then(r => r.arrayBuffer());
            await window.scene.events.invoke('import', [{ filename: 'splat_38000.ply', contents: new File([buf], 'splat_38000.ply') }]);
        });
        await page.waitForFunction(`(() => {
            const els = []; window.scene.forEachElement(e => els.push(e));
            const s = els.find(e => e.numSplats !== undefined);
            return !!s && s.numSplats > 0;
        })()`, { timeout: 600000 });
        await sleep(10000);

        // 截图（画布区域）
        const rect = await page.evaluate(() => {
            const c = document.querySelector('canvas');
            const r = c.getBoundingClientRect();
            return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
        });
        const shotPath = path.join(ROOT, '_tmp', 'blite-verify-shot.png');
        await page.screenshot({ path: shotPath, clip: rect });

        // 页内：正确投影算每个像素的最近中心距离；从截图找"亮但远"的像素
        const targets = await page.evaluate(async (shotB64) => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const cam = sc.camera;
            const proj = cam.camera.projectionMatrix.data;
            const view = cam.camera.viewMatrix.data;
            const world = splat.entity.getWorldTransform().data;
            const { width: W, height: H } = sc.targetSize;
            // 中心覆盖栅格
            const covered = new Uint8Array(W * H);
            for (let i = 0; i < n; i++) {
                if ((state[i] & 6) !== 0) continue;
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const vx = view[0] * px + view[4] * py + view[8] * pz + view[12];
                const vy = view[1] * px + view[5] * py + view[9] * pz + view[13];
                const vz = view[2] * px + view[6] * py + view[10] * pz + view[14];
                const cw = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
                if (!(cw > 0)) continue;
                const ndcX = (proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12]) / cw;
                const ndcY = (proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13]) / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                const sx = Math.floor((ndcX * 0.5 + 0.5) * W);
                const sy = Math.floor((0.5 - ndcY * 0.5) * H);
                if (sx >= 0 && sx < W && sy >= 0 && sy < H) covered[sy * W + sx] = 1;
            }
            // 截图 → ImageData（截图与画布同尺寸，DPR=1 假设；headless 1280×800 无缩放）
            const img = new Image();
            img.src = 'data:image/png;base64,' + shotB64;
            await new Promise((r, j) => { img.onload = r; img.onerror = j; });
            const cvs = document.createElement('canvas');
            cvs.width = W; cvs.height = H;
            const ctx = cvs.getContext('2d');
            ctx.drawImage(img, 0, 0, W, H);
            const pix = ctx.getImageData(0, 0, W, H).data;
            // 找"亮（luma>60）且切比雪夫距离最近中心 > 14"的像素，网格取样最多 12 个
            const targets = [];
            const minDistToCenter = (px, py) => {
                let best = Infinity;
                const R = 40;
                for (let y = Math.max(0, py - R); y <= Math.min(H - 1, py + R); y++) {
                    for (let x = Math.max(0, px - R); x <= Math.min(W - 1, px + R); x++) {
                        if (covered[y * W + x]) {
                            const d = Math.max(Math.abs(x - px), Math.abs(y - py));
                            if (d < best) best = d;
                        }
                    }
                }
                return best === Infinity ? Infinity : best;
            };
            for (let y = 100; y < 620 && targets.length < 16; y += 20) {
                for (let x = 300; x < 1150 && targets.length < 16; x += 20) {
                    const o = (y * W + x) * 4;
                    const luma = 0.2126 * pix[o] + 0.7152 * pix[o + 1] + 0.0722 * pix[o + 2];
                    if (luma > 60) {
                        const d = minDistToCenter(x, y);
                        if (d > 14) {
                            targets.push({ x, y, luma: +luma.toFixed(0), centerDist: d === Infinity ? null : d });
                        }
                    }
                }
            }
            return targets;
        }, fs.readFileSync(shotPath).toString('base64'));
        log(`可见但无中心的取样点 ${targets.length} 个:`);
        targets.forEach(t => log(`  (${t.x},${t.y}) luma=${t.luma} 最近中心=${t.centerDist}px`));
        if (!targets.length) {
            log('（本机位下没有此类像素 —— 换近景机位）');
        }

        // 逐个点击
        const rows = await page.evaluate(async (targets) => {
            const sc = window.scene;
            const els = []; sc.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const state = splat.splatData.getProp('state');
            const n = state.length;
            const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
            const { width: W, height: H } = sc.targetSize;
            const out = [];
            for (const t of targets) {
                sc.events.fire('select.none');
                await new Promise(r => setTimeout(r, 120));
                const before = countSelected();
                await sc.events.invoke('select.point', 'set', { x: t.x / W, y: t.y / H });
                await new Promise(r => setTimeout(r, 500));
                out.push({ x: t.x, y: t.y, selected: countSelected() - before });
            }
            sc.events.fire('select.none');
            return out;
        }, targets);
        const hit = rows.filter(r => r.selected > 0).length;
        log(`\n可见无中心像素命中 ${hit}/${rows.length}（修复前这些必然 0）`);
        rows.forEach(r => log(`  (${r.x},${r.y}) → ${r.selected}`));
        log(`fallback 日志条数: ${logs.length}`);
        logs.slice(0, 12).forEach(l => log('  ' + l));
        log('\nJSON ' + JSON.stringify({ targets, rows }));
        await page.close();
    } finally {
        await browser.close();
    }
})();
