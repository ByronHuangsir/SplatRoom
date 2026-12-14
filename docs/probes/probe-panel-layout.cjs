// 摄像机面板布局取证 + 设置面板飞行速度取证（2026-10-21 晚）
// 1) 量每个 row 里 label / value / 按钮的宽度，找"数值被挤压看不见"的具体元素（scrollWidth > clientWidth）
// 2) 打印设置面板 fly-speed 滑块的 min/max/value
// usage: node docs/probes/probe-panel-layout.cjs [--shot=_tmp/panel.png]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched, cleanupOrphanBrowsers } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => {
    const hit = process.argv.find(a => a.startsWith(`--${n}=`));
    return hit ? hit.slice(n.length + 3) : d;
};
const SHOT = arg('shot', '_tmp/panel-layout.png');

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

        // 展开摄像机面板（如果是折叠的）
        const expanded = await page.evaluate(() => {
            const panel = document.querySelector('#camera-panel');
            if (!panel) return 'no #camera-panel';
            const content = panel.querySelector('.camera-panel-content');
            const arrow = panel.querySelector('.camera-panel-collapse-arrow');
            let state = content ? (content.offsetParent === null ? 'hidden' : 'visible') : 'no-content';
            if (state !== 'visible' && arrow) {
                arrow.click();
                state = 'clicked';
            }
            return state + ' | panelW=' + panel.getBoundingClientRect().width.toFixed(0);
        });
        console.log('camera panel:', expanded);
        await sleep(600);

        // 打开设置面板
        await page.evaluate(() => { try { window.scene.events.fire('settingsPanel.toggleVisible'); } catch (e) {} });
        await sleep(900);

        const dump = await page.evaluate(() => {
            const out = { rows: [], panelWidths: {}, flySpeed: null, settingsSlider: [] };
            const panel = document.querySelector('#camera-panel');
            if (panel) {
                out.panelWidths.cameraPanel = panel.getBoundingClientRect().width;
                const content = panel.querySelector('.camera-panel-content');
                if (content) out.panelWidths.cameraContent = content.getBoundingClientRect().width;
                for (const row of panel.querySelectorAll('.camera-panel-row')) {
                    const r = { row: row.className, children: [], rowW: +row.getBoundingClientRect().width.toFixed(1) };
                    const label = row.querySelector('.camera-panel-label');
                    if (label) {
                        r.children.push({
                            kind: 'label', w: +label.getBoundingClientRect().width.toFixed(1),
                            text: label.textContent, sw: label.scrollWidth, cw: label.clientWidth
                        });
                    }
                    const val = row.querySelector('.camera-panel-axis-value');
                    if (val) {
                        const cs = getComputedStyle(val);
                        r.children.push({
                            kind: 'axis-value', w: +val.getBoundingClientRect().width.toFixed(1),
                            text: val.textContent, sw: val.scrollWidth, cw: val.clientWidth,
                            font: cs.fontSize + '/' + cs.fontFamily, pad: cs.padding
                        });
                    }
                    for (const btn of row.querySelectorAll('.camera-panel-axis-btn')) {
                        r.children.push({ kind: 'axis-btn', w: +btn.getBoundingClientRect().width.toFixed(1) });
                    }
                    for (const sl of row.querySelectorAll('.camera-panel-fov-slider, input')) {
                        r.children.push({
                            kind: 'slider', w: +sl.getBoundingClientRect().width.toFixed(1),
                            tag: sl.tagName, cls: sl.className
                        });
                    }
                    out.rows.push(r);
                }
            }
            // 设置面板：飞行速度
            const sp = document.querySelector('#settings-panel') || document.querySelector('.settings-panel');
            if (sp) {
                out.panelWidths.settings = sp.getBoundingClientRect().width;
                for (const row of sp.querySelectorAll('.settings-panel-row')) {
                    const label = row.querySelector('.settings-panel-row-label');
                    const slider = row.querySelector('.settings-panel-row-slider');
                    if (!slider) continue;
                    const inputs = Array.from(slider.querySelectorAll('input')).map(i => ({
                        type: i.type, min: i.min, max: i.max, step: i.step, value: i.value,
                        w: +i.getBoundingClientRect().width.toFixed(1)
                    }));
                    out.settingsSlider.push({
                        label: label ? label.textContent : '',
                        rowW: +row.getBoundingClientRect().width.toFixed(1),
                        labelW: label ? +label.getBoundingClientRect().width.toFixed(1) : null,
                        sliderW: +slider.getBoundingClientRect().width.toFixed(1),
                        inputs
                    });
                }
            }
            return out;
        });

        console.log('\n面板宽度:', JSON.stringify(dump.panelWidths));
        console.log('\n=== 摄像机面板 rows ===');
        for (const r of dump.rows) {
            console.log(`row w=${r.rowW}  ${r.row}`);
            for (const c of r.children) {
                const overflow = (c.sw && c.cw && c.sw > c.cw) ? `  ⚠️ 溢出 ${c.sw}>${c.cw}` : '';
                console.log(`   ${c.kind.padEnd(11)} w=${String(c.w).padStart(6)} ${c.text ? JSON.stringify(c.text).slice(0, 30) : ''}${c.font ? ' font=' + c.font : ''}${overflow}`);
            }
        }
        console.log('\n=== 设置面板滑块（含飞行速度）===');
        for (const s of dump.settingsSlider) {
            console.log(`"${s.label}" rowW=${s.rowW} labelW=${s.labelW} sliderW=${s.sliderW} inputs=${JSON.stringify(s.inputs)}`);
        }

        await page.screenshot({ path: SHOT });
        console.log('\nscreenshot ->', SHOT);
        await page.close();
    } finally {
        await browser.close();
        cleanupOrphanBrowsers();
    }
})();
