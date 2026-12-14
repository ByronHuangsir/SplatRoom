// SuperSplat 3.3.0 载入 —— 走原生文件输入（最可靠的一条路）。
// 先触发 doc.open（弹出自己的文件选择对话框），再找 input[type=file] 用 puppeteer 上传。
//
// usage: node docs/probes/probe-ss-open.cjs [--model=splat_dec300k.ply] [--file=dist/splat_dec300k.ply]
const puppeteer = require('puppeteer-core');
const path = require('path');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const FILE = path.resolve(arg('file', 'dist/splat_dec300k.ply'));

(async () => {
    cleanupOrphanBrowsers();
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 900000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu',
            '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--use-angle=default']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));
        await page.goto('http://localhost:3400/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForFunction('!!window.scene', { timeout: 60000 });
        await sleep(2500);

        // 触发打开对话框（不 await —— 它会等用户选文件）
        await page.evaluate(() => {
            try { window.scene.events.fire('doc.open'); } catch (e) { console.log('[fire err]', String(e)); }
        });
        await sleep(1500);

        const inputs = await page.evaluate(() => {
            const list = Array.from(document.querySelectorAll('input[type=file]')).map((el, i) => ({
                i, accept: el.accept || '', multiple: el.multiple, hidden: el.offsetParent === null
            }));
            return list;
        });
        console.log('input[type=file]:', JSON.stringify(inputs));

        if (inputs.length === 0) {
            console.log('没有 file input；打印可见的对话框元素帮助定位');
            const dom = await page.evaluate(() => {
                return Array.from(document.querySelectorAll('[class*=picker],[class*=dialog],[class*=drop]'))
                    .slice(0, 10).map(el => el.tagName + '.' + (el.className || '').toString().slice(0, 60));
            });
            console.log(JSON.stringify(dom, null, 1));
            await page.screenshot({ path: '_tmp/ss-open-dialog.png' });
            console.log('screenshot -> _tmp/ss-open-dialog.png');
            await page.close();
            return;
        }

        const handle = (await page.$$('input[type=file]'))[0];
        await handle.uploadFile(FILE);
        console.log('uploaded', FILE);

        for (let i = 0; i < 40; i++) {
            const info = await page.evaluate(() => {
                const sc = window.scene;
                let n = 0, cnt = 0;
                try { sc.forEachElement((e) => { cnt++; if (e.numSplats) n += e.numSplats; }); } catch (e) { }
                return { n, cnt };
            });
            if (i % 2 === 0) console.log(`  t+${i}s elements=${info.cnt} splats=${info.n}`);
            if (info.n > 1000) { console.log('载入成功：', JSON.stringify(info)); break; }
            await sleep(1000);
        }
        await page.screenshot({ path: '_tmp/ss-opened.png' });
        console.log('screenshot -> _tmp/ss-opened.png');
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
})();
