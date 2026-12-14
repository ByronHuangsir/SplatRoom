// 孤立斑点测量：两侧各渲染同一夹具，测斑点峰值亮度与等效直径
//
// usage: node docs/probes/probe-splat-dots.cjs [model]

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');
const { decodePng } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/png.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (s) => { console.log(s); };
const MODEL = process.argv[2] || 'dots.ply';

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 600000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    try {
        for (const t of [
            { name: 'splatroom', url: 'http://localhost:3621/?gpu=webgpu' },
            { name: 'supersplat', url: 'http://localhost:61734/' }
        ]) {
            step(`\n=========== ${t.name} ===========`);
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await page.waitForFunction('!!window.scene', { timeout: 120000 });
            await sleep(2500);
            await page.evaluate(async (m) => {
                const buf = await fetch('./' + m).then(r => r.arrayBuffer());
                await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
            }, MODEL);
            await sleep(8000);

            // 关网格：网格线会把所有斑点连通成一片，污染连通域测量
            await page.evaluate(() => {
                try { window.scene.events.fire('grid.setVisible', false); } catch (e) {}
                try { window.scene.events.fire('grid.setPlanes', []); } catch (e) {}
                try { if (window.scene.grid) window.scene.grid.visible = false; } catch (e) {}
            });
            await sleep(1500);

            // 俯视 + 固定绝对距离
            const cam = await page.evaluate(async (targetD) => {
                const c = window.scene.camera;
                try { c.fov = 75; } catch (e) {}
                if (typeof c.setAzimElev === 'function') c.setAzimElev(0, -90, 0);
                if (typeof c.setDistance === 'function') c.setDistance(1.0, 0);
                if (typeof c.onUpdate === 'function') c.onUpdate(0);
                await new Promise(r => setTimeout(r, 1200));
                const getPos = () => {
                    const p = (c.mainCamera || c.camera).getPosition();
                    return [p.x, p.y, p.z];
                };
                const focus = (() => { try { const f = c.focalPoint; return Array.isArray(f) ? f : [f.x, f.y, f.z]; } catch (e) { return [0, 0, 0]; } })();
                let norm = 1.0;
                const dist = () => { const p = getPos(); return Math.hypot(p[0] - focus[0], p[1] - focus[1], p[2] - focus[2]); };
                for (let i = 0; i < 4; i++) {
                    const cur = dist();
                    if (cur < 1e-3) break;
                    norm = norm * targetD / cur;
                    c.setDistance(norm, 0);
                    if (typeof c.onUpdate === 'function') c.onUpdate(0);
                    await new Promise(r => setTimeout(r, 300));
                }
                if (typeof c.onUpdate === 'function') c.onUpdate(0);
                await new Promise(r => setTimeout(r, 800));
                return { pos: getPos().map(v => +v.toFixed(2)), absDist: +dist().toFixed(2) };
            }, 45);
            step(`  cam=${JSON.stringify(cam)}`);

            const rect = await page.evaluate(() => {
                const c = document.querySelector('canvas');
                const r = c.getBoundingClientRect();
                return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
            });
            const shotPath = path.join('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/_tmp', `dots-${t.name}.png`);
            await page.screenshot({ path: shotPath, clip: rect });
            step(`  screenshot -> ${shotPath}`);

            // 分析：连通斑点
            const img = decodePng(fs.readFileSync(shotPath));
            const { width: W, height: H, channels: ch, data } = img;
            const lum = (x, y) => { const o = (y * W + x) * ch; return 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]; };
            const visited = new Uint8Array(W * H);
            const spots = [];
            const TH = 25;  // 高于黑背景
            for (let y = 0; y < H; y++) {
                for (let x = 0; x < W; x++) {
                    if (visited[y * W + x]) continue;
                    if (lum(x, y) < TH) { visited[y * W + x] = 1; continue; }
                    // BFS
                    const q = [[x, y]];
                    visited[y * W + x] = 1;
                    let peak = 0, sum = 0, n = 0, cx = 0, cy = 0;
                    let halfCount = 0;
                    while (q.length) {
                        const [qx, qy] = q.pop();
                        const l = lum(qx, qy);
                        if (l > peak) peak = l;
                        sum += l; n++; cx += qx; cy += qy;
                        if (l > peak * 0.5) halfCount++;
                        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                            const nx = qx + dx, ny = qy + dy;
                            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
                            const i2 = ny * W + nx;
                            if (visited[i2]) continue;
                            if (lum(nx, ny) >= TH) { visited[i2] = 1; q.push([nx, ny]); }
                            else visited[i2] = 1;
                        }
                    }
                    if (n > 30 && n < 20000) {
                        spots.push({ cx: +(cx / n).toFixed(0), cy: +(cy / n).toFixed(0), peak: +peak.toFixed(1), mean: +(sum / n).toFixed(1), area: n, equivDiam: +(2 * Math.sqrt(n / Math.PI)).toFixed(1), halfDiam: +(2 * Math.sqrt(halfCount / Math.PI)).toFixed(1) });
                    }
                }
            }
            spots.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
            step('  斑点（按位置）：cx,cy | peak | mean | area | eqDiam | halfDiam');
            for (const s of spots) step(`    ${s.cx},${s.cy} | ${s.peak} | ${s.mean} | ${s.area} | ${s.equivDiam} | ${s.halfDiam}`);
            await page.close();
        }
    } catch (e) {
        step('FATAL: ' + String(e).slice(0, 400));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
