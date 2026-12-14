// SuperSplat 3.3.0 最小载入验证：只做"打开模型 + 报高斯数 + 存一张图"，便于快速迭代。
// usage: node docs/probes/probe-ss-load.cjs [--model=splat_dec300k.ply]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const MODEL = arg('model', 'splat_dec300k.ply');
const TARGET = arg('target', '');

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
        page.on('console', (m) => {
            const t = m.text();
            if (/error|fail|warn/i.test(t)) console.log('[console]', t.slice(0, 200));
        });
        const url = TARGET || 'http://localhost:3400/';
        console.log('goto', url);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        console.log('dom ready');
        await page.waitForFunction('!!window.scene', { timeout: 60000 });
        console.log('scene ready');
        await sleep(2000);

        const api = await page.evaluate(() => {
            const ev = window.scene && window.scene.events;
            return {
                hasEvents: !!ev,
                keys: ev ? Object.getOwnPropertyNames(Object.getPrototypeOf(ev)) : [],
                hasInvoke: !!(ev && ev.invoke),
                hasFn: !!(ev && ev.fn),
                camApi: window.scene && window.scene.camera ? Object.getOwnPropertyNames(Object.getPrototypeOf(window.scene.camera)).filter(k => /azim|elev|focus|zoom|dist/i.test(k)) : []
            };
        });
        console.log('API:', JSON.stringify(api));

        if (TARGET) {
            // URL 带参（如 ?content=）时跳过 doc.load，直接看高斯数
            for (let i = 0; i < 30; i++) {
                const info = await page.evaluate(() => {
                    const sc = window.scene; let n = 0, cnt = 0;
                    try { sc.forEachElement((e) => { cnt++; if (e.numSplats) n += e.numSplats; }); } catch (e) {}
                    return { n, cnt };
                });
                console.log(`  t+${i}s elements=${info.cnt} splats=${info.n}`);
                if (info.n > 1000) break;
                await sleep(1000);
            }
            await page.screenshot({ path: '_tmp/ss-load.png' });
            console.log('screenshot -> _tmp/ss-load.png');
            await page.close();
            return;
        }
        console.log('doc.load...');
        const r = await page.evaluate(async (model) => {
            const out = { steps: [] };
            try {
                const resp = await fetch(`http://localhost:3100/${model}`);
                out.http = resp.status;
                const buf = await resp.arrayBuffer();
                out.bytes = buf.byteLength;
                const file = new File([buf], model, { type: 'application/octet-stream' });
                const ev = window.scene.events;
                out.result = await ev.invoke('doc.load', file);
                out.steps.push('doc.load returned');
            } catch (e) {
                out.err = String(e).slice(0, 300);
            }
            return out;
        }, MODEL);
        console.log('load:', JSON.stringify(r));

        for (let i = 0; i < 24; i++) {
            const info = await page.evaluate(() => {
                const sc = window.scene;
                let n = 0, cnt = 0;
                try {
                    sc.forEachElement((e) => { cnt++; if (e.numSplats) n += e.numSplats; });
                } catch (e) { }
                return { n, cnt };
            });
            console.log(`  t+${i}s elements=${info.cnt} splats=${info.n}`);
            if (info.n > 1000) break;
            await sleep(1000);
        }
        await page.screenshot({ path: '_tmp/ss-load.png' });
        console.log('screenshot -> _tmp/ss-load.png');
        await page.close();
    } finally {
        await browser.close();
    }
})();
