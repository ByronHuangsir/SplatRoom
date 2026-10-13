// 排序键取证探针（2026-10-13）—— 把"排序错在哪"从猜测变成数字
//
// 依赖：scripts/apply-patches.js 的 **Patch 14**（排序自检钩子）。
//   globalThis.__SPLATROOM_SORT_DEBUG__ = { keepKeys: 1 }
//     ⇒ 引擎每帧把当帧真实使用的 minDist/maxDist/numBits/位姿/binWeights 记进 `.last` / `.lastBin`，
//       并让基数排序**不原地破坏** sortKeys ⇒ 投影器写入的原始键可以被回读。
//
// 两个已经踩过、写在注释里免得再踩的坑：
//   1. StorageBuffer.read(...) 必须传 **immediate=true**。引擎的 readBuffer 在非 immediate 分支
//      不 submit 命令队列，直接 mapAsync 会读到全 0（第一版探针因此误判"projCache 全空"）。
//   2. projCache **不可回读**：它由 `new StorageBuffer(device, bytes)` 创建，没带 BUFFERUSAGE_COPY_SRC，
//      copyBufferToBuffer 会被丢弃 ⇒ 出来的全是 0。sortKeys 带了该 usage，可以回读。
//      所以"哪个键属于哪一层"只能靠**几何标定**：夹具两层的 dist 已知，据此认键群。
//
// usage: node docs/probes/probe-sort-keys.cjs "<baseUrl>" [model] [--gpu=webgpu] [--elev=-90] [--under-y=-3]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');

const arg = (n, d) => { const h = process.argv.slice(2).find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const BASE = process.argv[2] || 'http://localhost:3621';
const MODEL = process.argv[3] || 'floor1m.ply';
const GPU = arg('gpu', 'webgpu');
const ELEV = parseFloat(arg('elev', '-90'));
const UNDER_Y = parseFloat(arg('under-y', '-3'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const step = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 1800000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', e => step('pageerror: ' + String(e).slice(0, 160)));
        await page.goto(`${BASE}/?gpu=${GPU}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(1500);
        await page.evaluate(() => {
            globalThis.__SPLATROOM_TIER_LOD__ = false;
            globalThis.__SPLATROOM_MOTION_QUALITY__ = false;
            globalThis.__SPLATROOM_MOTION_CONTRIBUTION__ = false;
            globalThis.__SPLATROOM_MIN_PIXEL_SIZE__ = false;
            globalThis.__SPLATROOM_IMPORT_FULL__ = true;
            globalThis.__SPLATROOM_SORT_DEBUG__ = { keepKeys: 1 };
        });
        await page.evaluate((m) => {
            fetch('./' + m).then(r => r.arrayBuffer()).then(buf => window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }])).catch(() => { });
        }, MODEL);
        {
            const t0 = Date.now(); let n = 0;
            while (Date.now() - t0 < 300000) { await sleep(2000); n = await page.evaluate(() => window.scene.getElementsByType('splat').length).catch(() => 0); if (n > 0) break; }
            step(`splats=${n}`);
            if (!n) { await page.close(); return; }
        }
        await sleep(8000);

        const res = await page.evaluate(async (o) => {
            const scene = window.scene, cam = scene.camera;
            const pose = async (azim, elev, settle = 2600) => {
                if (typeof cam.setAzimElev === 'function') cam.setAzimElev(azim, elev);
                else { cam.azim = azim; cam.elevation = elev; }
                cam.ortho = false; cam.onUpdate(0); scene.forceRender = true;
                await new Promise(r => setTimeout(r, settle));
            };
            await pose(0, 0, 1400);
            await pose(0, o.elev, 3000);

            // ⚠️ 关键隔离步骤：sortKeys 数组是**复用**的，投影器每帧只写 [0, numVisible) 槽位。
            //    若上一个测试角度的可见数 > 当前角度，高索引槽位会**保留上一角度的旧键** ——
            //    第一版探针因此看到"地板里混着一层连续分布的深度"（其实是上一个角度的残留）。
            //    做法：先 clear() 整个键数组，再微动一次相机触发重投影 ⇒ 非零键必然全来自当前帧。
            const dbgEarly = globalThis.__SPLATROOM_SORT_DEBUG__;
            const skRef = dbgEarly && dbgEarly.renderer && dbgEarly.renderer.projector && dbgEarly.renderer.projector.sortKeys;
            if (skRef) {
                try { await skRef.clear(); } catch (e) { out.clearErr = String(e).slice(0, 100); }
                await pose(0.0001, o.elev, 2600);   // 位姿微变 ⇒ 复用键失效 ⇒ 强制重投影
            }

            // ---- 导入后的真实 AABB（验证坐标有没有在导入期被改写） ----
            const aabb = [];
            try {
                for (const e of scene.getElementsByType('splat')) {
                    const g = e.gsplat || e.splat || e.entity || e;
                    for (const k of ['aabb', 'customAabb', '_aabb', 'bounds', 'localBounds']) {
                        const v = g && g[k];
                        if (v && typeof v.getMin === 'function') {
                            const mn = v.getMin(), mx = v.getMax();
                            aabb.push({ prop: k, min: [+mn.x.toFixed(4), +mn.y.toFixed(4), +mn.z.toFixed(4)], max: [+mx.x.toFixed(4), +mx.y.toFixed(4), +mx.z.toFixed(4)] });
                        }
                    }
                }
            } catch (e2) { /* ignore */ }

            const dbg = globalThis.__SPLATROOM_SORT_DEBUG__;
            const out = { last: null, lastBin: null, err: null, stats: null, expect: null, aabb };
            if (!dbg || !dbg.renderer) { out.err = 'no __SPLATROOM_SORT_DEBUG__.renderer（Patch 14 缺失？或走的不是 unified 通路）'; return out; }
            out.last = dbg.last; out.lastBin = dbg.lastBin;

            const sk = dbg.renderer.projector && dbg.renderer.projector.sortKeys;
            if (!sk) { out.err = 'projector.sortKeys missing'; return out; }

            // ---- 回读排序键 ----
            const n = Math.min(dbg.last.elementCount, Math.floor(sk.byteSize / 4));
            const bytes = n * 4;
            const u8 = new Uint8Array(bytes);
            const got = await sk.read(0, bytes, u8, true);
            const src = (got && got.buffer && got.byteLength === bytes) ? got : u8;
            const keys = new Uint32Array(src.buffer, src.byteOffset, n);

            // ---- 回读 projCache（Patch 14b 给了 COPY_SRC）⇒ 拿到每个槽位的高斯世界中心 ----
            const pc = dbg.renderer.projector && dbg.renderer.projector.projCache;
            let cache = null, fcache = null, stride = (dbg.last && dbg.last.cacheStride) || 12;
            if (pc) {
                const slotCount = Math.min(n, Math.floor(pc.byteSize / (stride * 4)));
                const cBytes = slotCount * stride * 4;
                const cU8 = new Uint8Array(cBytes);
                const cGot = await pc.read(0, cBytes, cU8, true);
                const cSrc = (cGot && cGot.buffer && cGot.byteLength === cBytes) ? cGot : cU8;
                cache = new Uint32Array(cSrc.buffer, cSrc.byteOffset, slotCount * stride);
                fcache = new Float32Array(cache.buffer, cache.byteOffset, cache.length);
            }

            // ---- 几何标定：两层各自的 dist / bin / 期望 depth ----
            const L = dbg.last, B = dbg.lastBin;
            const expect = {};
            if (B && B.binWeights && B.binWeights.length) {
                const cz = L.cameraDir.map(v => -v);          // getZ = -forward（相机看向 -Z）
                const cp = L.cameraPos;
                const bw = B.binWeights, range = L.range || 1;
                const projOf = (y) => (0 - cp[0]) * cz[0] + (y - cp[1]) * cz[1] + (0 - cp[2]) * cz[2];
                const keyOf = (y) => {
                    const dist = projOf(y) - L.minDist;
                    const d = Math.max(0, Math.min(31.999, dist / range * 32));
                    const bin = Math.floor(d), frac = d - bin;
                    const depth = Math.floor(bw[bin * 2] + bw[bin * 2 + 1] * frac);
                    return { dist: +dist.toFixed(4), bin, frac: +frac.toFixed(4), depth };
                };
                expect.floor = keyOf(0);
                expect.under = keyOf(o.underY);
                expect.note = 'depth 大 ⇒ 键大 ⇒ 升序排序下后画 ⇒ 应当压住另一层';
            }
            out.expect = expect;

            // ---- 键分布统计 ----
            const histD = new Map();   // depth(=key>>>8) -> 槽位数
            const histTie = new Map(); // tie(=key&255) -> 槽位数
            let nonZero = 0, kmin = Infinity, kmax = 0;
            for (let i = 0; i < n; i++) {
                const k = keys[i] >>> 0;
                if (k === 0) continue;
                nonZero++;
                const d = k >>> 8;
                histD.set(d, (histD.get(d) || 0) + 1);
                histTie.set(k & 255, (histTie.get(k & 255) || 0) + 1);
                if (k < kmin) kmin = k;
                if (k > kmax) kmax = k;
            }
            // ---- 分层：用 projCache 里的世界中心把键对应回几何（不再靠猜） ----
            let layers = null;
            if (fcache) {
                const mk = (name) => ({ name, n: 0, kmin: Infinity, kmax: 0, dmin: Infinity, dmax: 0, distinct: new Set(), ymin: Infinity, ymax: -Infinity, ysum: 0 });
                const Lf = mk('floor(y=0)'), Lu = mk('under(y=-3)'), Lo = mk('other'), Le = { name: 'empty', n: 0 };
                const yHist = new Map();
                for (let i = 0; i < n; i++) {
                    const b = i * stride;
                    const x = fcache[b + 9], y = fcache[b + 10], z = fcache[b + 11];
                    if (x === 0 && y === 0 && z === 0) { Le.n++; continue; }
                    const yk = y.toFixed(2);
                    yHist.set(yk, (yHist.get(yk) || 0) + 1);
                    const t = Math.abs(y) < 0.5 ? Lf : (Math.abs(y - o.underY) < 0.5 ? Lu : Lo);
                    const k = keys[i] >>> 0, d = k >>> 8;
                    t.n++; t.distinct.add(d);
                    if (k < t.kmin) t.kmin = k;
                    if (k > t.kmax) t.kmax = k;
                    if (d < t.dmin) t.dmin = d;
                    if (d > t.dmax) t.dmax = d;
                    if (y < t.ymin) t.ymin = y;
                    if (y > t.ymax) t.ymax = y;
                    t.ysum += y;
                }
                const fin = (t) => ({
                    name: t.name, n: t.n,
                    yMin: t.n ? +t.ymin.toFixed(3) : null,
                    yMax: t.n ? +t.ymax.toFixed(3) : null,
                    yMean: t.n ? +(t.ysum / t.n).toFixed(3) : null,
                    keyMin: t.n ? t.kmin >>> 0 : null, keyMax: t.n ? (t.kmax >>> 0) : null,
                    depthMin: t.n ? t.dmin : null, depthMax: t.n ? t.dmax : null, distinctDepths: t.distinct.size
                });
                layers = [fin(Lf), fin(Lu), fin(Lo), { name: 'empty', n: Le.n }];
                layers.yTop = [...yHist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
                layers.yDistinct = yHist.size;
                // 层间键区间重叠：>0 意味着两层在键空间里**混在一起**，排序无法把它们分开
                if (Lf.n && Lu.n) {
                    const lo = Math.max(Lf.dmin, Lu.dmin), hi = Math.min(Lf.dmax, Lu.dmax);
                    layers.overlapDepthRange = hi >= lo ? { lo, hi, span: hi - lo } : null;
                }
            }

            // ---- depth -> bin 反查：直接看"槽位落在哪几个 bin"，比相邻聚类可靠得多 ----
            const binHist = new Array(32).fill(0);
            const bins = [];
            if (B && B.binWeights && B.binWeights.length === 64) {
                for (let i = 0; i < 32; i++) bins.push({ base: B.binWeights[i * 2], divider: B.binWeights[i * 2 + 1] });
                for (const [d, c] of histD) {
                    let bi = 0;
                    for (let i = 31; i >= 0; i--) { if (d >= bins[i].base) { bi = i; break; } }
                    binHist[bi] += c;
                }
            }
            out.bins = bins.map((b, i) => ({ bin: i, base: b.base, divider: b.divider, slots: binHist[i] })).filter(b => b.slots > 0);

            const groups = [...histD.entries()].sort((a, b) => a[0] - b[0]);
            // 把相邻 depth（gap <= 4096）并成一个"键群"：每层内部因 binFrac 连续会占一段 depth
            const clusters = [];
            for (const [d, c] of groups) {
                const last = clusters[clusters.length - 1];
                if (last && d - last.dmax <= 4096) { last.dmax = d; last.n += c; last.depths++; }
                else clusters.push({ dmin: d, dmax: d, n: c, depths: 1 });
            }
            clusters.sort((a, b) => b.n - a.n);
            const topDepths = [...histD.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
                .map(([d, c]) => ({ depth: d, n: c }));

            out.stats = {
                slots: n, nonZero,
                keyMin: kmin === Infinity ? null : kmin >>> 0,
                keyMax: kmax ? kmax >>> 0 : null,
                depthMin: kmin === Infinity ? null : (kmin >>> 8),
                depthMax: kmax ? (kmax >>> 8) : null,
                distinctDepths: histD.size,
                distinctTies: histTie.size,
                layers,
                clusters: clusters.slice(0, 8),
                topDepths,
                sampleFirst8: Array.from(keys.slice(0, 8)).map(v => ({ key: v >>> 0, depth: v >>> 8, tie: v & 255 }))
            };
            return out;
        }, { elev: ELEV, underY: UNDER_Y });

        step(`gpu=${GPU} model=${MODEL} elev=${ELEV} underY=${UNDER_Y}`);
        if (res.err) { step('ERR: ' + res.err); await page.close(); return; }
        step('--- 导入后的 AABB（坐标是否被导入期改写？）---');
        step('  aabb    = ' + JSON.stringify(res.aabb));
        step('--- 引擎当帧参数 ---');
        step('  last    = ' + JSON.stringify(res.last));
        if (res.lastBin) step('  binWeights(64) = ' + JSON.stringify(res.lastBin.binWeights));
        step('--- 槽位落在哪些 bin（base/divider/槽位数）---');
        step('  bins    = ' + JSON.stringify(res.bins));
        step('--- 几何标定（两层各自应得的 bin/depth）---');
        step('  expect  = ' + JSON.stringify(res.expect));
        step('--- 回读到的排序键分布 ---');
        step('  stats   = ' + JSON.stringify(res.stats, null, 1));
        await page.close();
    } catch (e) {
        console.log('FATAL ' + String(e).slice(0, 600));
    } finally {
        await browser.close();
    }
})();
