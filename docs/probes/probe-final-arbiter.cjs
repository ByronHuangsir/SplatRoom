// 终审：同一 evaluate 内（相机零移动窗口）——
//   myCount = 自己按 core 公式数 (60,40)/(160,135)/(660,40) 的 7×7 框内活中心
//   maskHits = hook 到 applySelectionMask 的真实掩码 255 行数
// myCount>0 而 maskHits=0 ⇒ 管线与 core 数学不一致（还有隐藏差异）
// myCount=0 且 maskHits=0 ⇒ 掩码正确，根因 = 该像素的可见表面由"中心在框外的大椭圆"画出（中心覆盖缺口）
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (s) => console.log(s);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2000);
        await page.evaluate(() => {
            try { globalThis.__SPLATROOM_MOTION_QUALITY__ = false; } catch (e) {}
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

        const res = await page.evaluate(async () => {
            // hook（若尚未装）
            const els = []; window.scene.forEachElement(e => els.push(e));
            const splat = els.find(e => e.numSplats !== undefined);
            const proto = Object.getPrototypeOf(splat.state);
            if (!globalThis.__maskHooked) {
                const names = Object.getOwnPropertyNames(proto);
                for (const nm of names) {
                    const d = Object.getOwnPropertyDescriptor(proto, nm);
                    if (d && typeof d.value === 'function' && nm === 'applySelectionMask') {
                        const orig = d.value;
                        proto[nm] = async function (preMask, mask, managed, op) {
                            let hits = 0;
                            for (let i = 0; i < mask.length; i++) if (mask[i] === 255) hits++;
                            globalThis.__lastMaskHits = hits;
                            return orig.call(this, preMask, mask, managed, op);
                        };
                        globalThis.__maskHooked = true;
                        break;
                    }
                }
            }

            const sc = window.scene;
            const cam = sc.camera;
            const data = splat.splatData;
            const xs = data.getProp('x'), ys = data.getProp('y'), zs = data.getProp('z');
            const state = data.getProp('state');
            const n = data.numSplats;
            const proj = Array.from(cam.camera.projectionMatrix.data);
            const view = Array.from(cam.camera.viewMatrix.data);
            const world = Array.from(splat.entity.getWorldTransform().data);
            const mul = (a, b, out) => {
                for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                }
            };
            const tmp = new Float64Array(16), m = new Float64Array(16);
            mul(view, world, tmp); mul(proj, tmp, m);
            const { width: W, height: H } = sc.targetSize;

            // 一趟投影缓存
            const SX = new Int32Array(n).fill(-1), SY = new Int32Array(n).fill(-1);
            for (let i = 0; i < n; i++) {
                if ((state[i] & 6) !== 0) continue;
                const lx = xs[i], ly = ys[i], lz = zs[i];
                const px = world[0] * lx + world[4] * ly + world[8] * lz + world[12];
                const py = world[1] * lx + world[5] * ly + world[9] * lz + world[13];
                const pz = world[2] * lx + world[6] * ly + world[10] * lz + world[14];
                const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
                if (!(cw > 0)) continue;
                const ndcX = (m[0] * px + m[4] * py + m[8] * pz + m[12]) / cw;
                const ndcY = (m[1] * px + m[5] * py + m[9] * pz + m[13]) / cw;
                if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) continue;
                SX[i] = Math.floor((ndcX * 0.5 + 0.5) * W);
                SY[i] = Math.floor((0.5 - ndcY * 0.5) * H);
            }
            const myCount = (px, py) => {
                let c = 0;
                for (let i = 0; i < n; i++) {
                    if (SX[i] < 0) continue;
                    if (Math.abs(SX[i] - px) <= 3 && Math.abs(SY[i] - py) <= 3) c++;
                }
                return c;
            };
            // 最近中心距离（对失败分析有用）
            const nearestCenter = (px, py) => {
                let best = Infinity, bid = -1;
                for (let i = 0; i < n; i++) {
                    if (SX[i] < 0) continue;
                    const dx = SX[i] - px, dy = SY[i] - py;
                    const d2 = dx * dx + dy * dy;
                    if (d2 < best) { best = d2; bid = i; }
                }
                return { dist: +Math.sqrt(best).toFixed(2), id: bid };
            };

            const countSelected = () => { let c = 0; for (let i = 0; i < n; i++) if (state[i] & 1) c++; return c; };
            const out = [];
            for (const pt of [{ x: 60, y: 40 }, { x: 160, y: 135 }, { x: 660, y: 40 }, { x: 460, y: 230 }]) {
                const my = myCount(pt.x, pt.y);
                const near = nearestCenter(pt.x, pt.y);
                sc.events.fire('select.none');
                await new Promise(r => setTimeout(r, 120));
                const before = countSelected();
                globalThis.__lastMaskHits = -1;
                await sc.events.invoke('select.point', 'set', { x: pt.x / W, y: pt.y / H });
                await new Promise(r => setTimeout(r, 600));
                out.push({
                    pt, myCount: my, maskHits: globalThis.__lastMaskHits,
                    selected: countSelected() - before,
                    nearestCenterPx: near.dist
                });
            }
            sc.events.fire('select.none');
            return { W, H, results: out };
        });
        log(JSON.stringify(res, null, 1));
        await page.close();
    } finally {
        await browser.close();
    }
})();
