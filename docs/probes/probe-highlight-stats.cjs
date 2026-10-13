// 高光/动态范围体检：对两张截图（已按几何裁掉 UI 带）统计亮度分布的高端。
// 目的：判断"我们的高光是不是被压掉/削掉"——这类差异与取景无关，比均值色调更能定性。
//
// usage: node probe-highlight-stats.cjs "<图A>" "<图B>" [labelA] [labelB]
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const A = process.argv[2], B = process.argv[3];
const LA = process.argv[4] || 'A', LB = process.argv[5] || 'B';
const b64 = (p) => fs.readFileSync(p).toString('base64');

(async () => {
    const browser = await launchPatched(puppeteer, { executablePath: EDGE, headless: 'new', protocolTimeout: 600000, args: ['--no-sandbox'] });
    try {
        const page = await browser.newPage();
        await page.goto('about:blank');
        const out = await page.evaluate(async (a64, b64s) => {
            const load = (s) => new Promise((r, j) => { const i = new Image(); i.onload = () => r(i); i.onerror = j; i.src = 'data:image/png;base64,' + s; });
            const [ia, ib] = await Promise.all([load(a64), load(b64s)]);
            const grab = (img) => { const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0); return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data }; };
            const stat = (im, name) => {
                const { w, h, d } = im;
                // 几何裁掉边缘（顶部标题栏 / 底部状态条 / 左侧面板），并排除近黑背景
                const X0 = Math.round(w * 0.12), X1 = Math.round(w * 0.98), Y0 = Math.round(h * 0.05), Y1 = Math.round(h * 0.95);
                const L = [], R = [], G = [], Bl = [];
                for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
                    const p = (y * w + x) * 4, r = d[p], g = d[p + 1], b = d[p + 2];
                    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    if (l <= 15) continue;                       // 背景
                    L.push(l); R.push(r); G.push(g); Bl.push(b);
                }
                L.sort((p, q) => p - q);
                const q = (f) => L.length ? L[Math.min(L.length - 1, Math.round(f * (L.length - 1)))] : 0;
                const cnt = (t) => L.filter(v => v > t).length;
                const nzMax = L.length ? L[L.length - 1] : 0;
                // 全图（含背景）里最亮像素，用于判断是否被削顶
                let gmax = 0, gmaxRGB = [0, 0, 0];
                for (let i = 0; i < w * h; i++) { const p = i * 4; const l = 0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2]; if (l > gmax) { gmax = l; gmaxRGB = [d[p], d[p + 1], d[p + 2]]; } }
                const sat = (t) => { let n = 0, c = 0; for (let i = 0; i < L.length; i++) { if (L[i] > t) { c++; const mx = Math.max(R[i], G[i], Bl[i]), mn = Math.min(R[i], G[i], Bl[i]); n += mx ? (mx - mn) / mx : 0; } } return c ? +(n / c).toFixed(4) : 0; };
                const cntChan = (ch, t) => ch.filter(v => v > t).length;
                return {
                    name, size: `${w}x${h}`, region: `x[${X0},${X1}) y[${Y0},${Y1})`, modelPx: L.length,
                    p50: +q(0.5).toFixed(2), p90: +q(0.9).toFixed(2), p99: +q(0.99).toFixed(2), p999: +q(0.999).toFixed(2), max: +nzMax.toFixed(2),
                    over: { 100: cnt(100), 150: cnt(150), 200: cnt(200), 230: cnt(230), 250: cnt(250) },
                    overPct: { 100: +(cnt(100) / L.length * 100).toFixed(3), 150: +(cnt(150) / L.length * 100).toFixed(3), 200: +(cnt(200) / L.length * 100).toFixed(3), 230: +(cnt(230) / L.length * 100).toFixed(3), 250: +(cnt(250) / L.length * 100).toFixed(3) },
                    chanOver200: { R: cntChan(R, 200), G: cntChan(G, 200), B: cntChan(Bl, 200) },
                    satOver200: sat(200), satOver100: sat(100),
                    globalMax: +gmax.toFixed(1), globalMaxRGB: gmaxRGB
                };
            };
            return { A: stat(grab(ia), 'A'), B: stat(grab(ib), 'B') };
        }, b64(A), b64(B));

        const show = (X) => {
            console.log(`\n===== ${X.name} ${X.size} 区域 ${X.region} 模型像素 ${X.modelPx} =====`);
            console.log(`  亮度分位 p50=${X.p50} p90=${X.p90} p99=${X.p99} p99.9=${X.p999} 最大=${X.max}`);
            console.log(`  超阈像素数: >100 ${X.over[100]}  >150 ${X.over[150]}  >200 ${X.over[200]}  >230 ${X.over[230]}  >250 ${X.over[250]}`);
            console.log(`  超阈占比 %: >100 ${X.overPct[100]}  >150 ${X.overPct[150]}  >200 ${X.overPct[200]}  >230 ${X.overPct[230]}  >250 ${X.overPct[250]}`);
            console.log(`  通道 >200 个数: R=${X.chanOver200.R} G=${X.chanOver200.G} B=${X.chanOver200.B}`);
            console.log(`  高光平均饱和度: >100 区 ${X.satOver100}  >200 区 ${X.satOver200}`);
            console.log(`  全图最亮像素 ${X.globalMax} RGB=${JSON.stringify(X.globalMaxRGB)}`);
        };
        const A2 = { ...out.A, name: LA }, B2 = { ...out.B, name: LB };
        show(A2); show(B2);
        console.log('\n对比: 高光占比(>200) 参考/我们 = ' + (A2.overPct[200] / Math.max(1e-9, B2.overPct[200])).toFixed(2) + '×');
        console.log('      p99 参考/我们 = ' + (A2.p99 / Math.max(1e-9, B2.p99)).toFixed(3) + '   p99.9 参考/我们 = ' + (A2.p999 / Math.max(1e-9, B2.p999)).toFixed(3));
    } finally { await browser.close(); }
})().catch(e => { console.error('fatal:', e && e.message); process.exit(1); });
