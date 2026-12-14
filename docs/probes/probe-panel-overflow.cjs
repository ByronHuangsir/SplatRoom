// 左面板溢出取证（2026-10-21 晚）
// 找出所有"右边缘超出面板内容区"或"文字被裁"的元素，给出可复制的选择器路径，
// 用于修 camera-panel / 变换面板里被挤压的数值框。
// usage: node docs/probes/probe-panel-overflow.cjs
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
        await page.goto('http://localhost:3100/?gpu=webgpu', { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000 });
        await sleep(2500);
        // 展开左面板里的折叠区块（相机 / 变换等）
        await page.evaluate(() => {
            for (const arrow of document.querySelectorAll('#camera-panel .camera-panel-collapse-arrow, .panel-header')) {
                const panel = arrow.closest('#camera-panel');
                if (panel) {
                    const c = panel.querySelector('.camera-panel-content');
                    if (c && c.offsetParent === null) arrow.click();
                }
            }
        });
        await sleep(600);

        const report = await page.evaluate(() => {
            const path = (el) => {
                const parts = [];
                let cur = el;
                for (let i = 0; i < 4 && cur && cur !== document.body; i++) {
                    let sel = cur.tagName.toLowerCase();
                    const cls = (cur.className || '').toString().split(/\s+/).filter(c => c && !c.startsWith('pcui-element') && !c.startsWith('font-')).slice(0, 2);
                    if (cls.length) sel += '.' + cls.join('.');
                    parts.unshift(sel);
                    cur = cur.parentElement;
                }
                return parts.join(' > ');
            };
            // 左面板容器（场景管理器）
            let panel = null;
            for (const el of document.querySelectorAll('div, section')) {
                const r = el.getBoundingClientRect();
                if (r.x < 5 && r.width > 150 && r.width < 400 && r.height > 300) { panel = el; break; }
            }
            const panelRight = panel ? panel.getBoundingClientRect().right : 0;
            const out = { panelRight: +panelRight.toFixed(1), overflow: [], clippedText: [] };

            for (const el of document.querySelectorAll('#camera-panel *, .camera-panel-row *')) {
                const r = el.getBoundingClientRect();
                if (r.width === 0) continue;
                if (r.right > panelRight + 0.5) {
                    out.overflow.push({
                        sel: path(el),
                        text: (el.tagName === 'INPUT' ? el.value : (el.textContent || '')).slice(0, 14),
                        x: +r.left.toFixed(0), right: +r.right.toFixed(0), w: +r.width.toFixed(0)
                    });
                }
            }
            // 所有 input：看内容是否被裁（scrollWidth > clientWidth）
            for (const inp of document.querySelectorAll('#camera-panel input, .camera-panel-row input, .bound-transform input, [class*=transform] input')) {
                const r = inp.getBoundingClientRect();
                const cs = getComputedStyle(inp);
                if (inp.scrollWidth > inp.clientWidth + 1 || r.width < 30) {
                    out.clippedText.push({
                        sel: path(inp), value: inp.value, w: +r.width.toFixed(0),
                        sw: inp.scrollWidth, cw: inp.clientWidth, pad: cs.padding, font: cs.fontSize
                    });
                }
            }
            return out;
        });

        console.log('面板右边界 x =', report.panelRight);
        console.log('\n=== 超出面板的元素 ===');
        if (!report.overflow.length) console.log('  无');
        for (const o of report.overflow) {
            console.log(`  right=${o.right} w=${o.w} "${o.text}"  ${o.sel}`);
        }
        console.log('\n=== 被裁/过窄的输入框 ===');
        if (!report.clippedText.length) console.log('  无');
        for (const c of report.clippedText) {
            console.log(`  w=${c.w} sw=${c.sw} cw=${c.cw} pad=${c.pad} value="${c.value}"  ${c.sel}`);
        }
        await page.close();
    } finally { await browser.close(); cleanupOrphanBrowsers(); }
})();
