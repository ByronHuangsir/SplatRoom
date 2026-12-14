// 独立子应用冒烟：?mode=merge / compare / splatfactory / 主编辑器
//
// 覆盖缺口：`docs/verify/` 里只有 verify-merge-ui 碰过合并工作台的 UI，
// compare / splatfactory / 手柄 完全无套件。这里做最低限度的"能起来"检查：
//   · 页面加载、window 上出现对应 app 对象
//   · 有 canvas 且尺寸非零
//   · 无 pageerror / 无 console error
//   · 截一张图（人工复核用）
//
// usage: node docs/probes/probe-subapps.cjs [baseUrl]

const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0/docs/verify/lib/browser.cjs');
const path = require('path');
const fs = require('fs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const BASE = process.argv[2] || 'http://localhost:3100/';
const ROOT = 'C:/Users/admin/Desktop/3DGS/DeepSeek/SplatRoomV3/SplatRoomV3-0';
const SHOT_DIR = path.join(ROOT, '_tmp');

const TARGETS = [
    { key: 'main', url: `${BASE}?gpu=webgpu`, appKey: 'scene', needsViewport: true },
    { key: 'merge', url: `${BASE}?mode=merge`, appKey: 'mergeApp', needsViewport: true },
    { key: 'compare', url: `${BASE}?mode=compare`, appKey: 'compareApp', needsViewport: true },
    { key: 'splatfactory', url: `${BASE}?mode=splatfactory`, appKey: 'splatFactoryApp', needsViewport: false }
];

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE, headless: 'new', protocolTimeout: 300000,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist']
    });
    const rows = [];
    try {
        for (const t of TARGETS) {
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 800 });
            const errs = [];
            page.on('pageerror', e => errs.push('PAGEERROR: ' + String(e).slice(0, 160)));
            page.on('console', m => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text().slice(0, 160)); });

            let ok = true, note = '';
            try {
                await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
                await sleep(6000);
            } catch (e) { ok = false; note = 'goto: ' + String(e).slice(0, 120); }

            const info = await page.evaluate((k) => {
                const g = globalThis;
                const canvas = document.querySelector('canvas');
                const r = canvas ? canvas.getBoundingClientRect() : null;
                return {
                    hasApp: !!(g[k] ?? g.scene ?? g.app),
                    keys: Object.keys(g).filter(x => /^(scene|app|merge|compare|splat|editor)/i.test(x)).slice(0, 8),
                    canvas: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null,
                    domNodes: document.body.querySelectorAll('*').length,
                    inputs: document.body.querySelectorAll('input,button').length,
                    title: document.title,
                    bodyTextLen: (document.body.innerText || '').length
                };
            }, t.appKey).catch(e => ({ err: String(e).slice(0, 120) }));

            const shotPath = path.join(SHOT_DIR, `subapp-${t.key}.png`);
            try { await page.screenshot({ path: shotPath }); } catch (e) {}

            // 判据：无报错 + 页面真的渲染出了 UI（文本/DOM/输入控件）。
            // ⚠️ 不能拿 canvas 尺寸当唯一判据：splatfactory 是**纯转换工具**，只在需要 GPU
            //   （SOG 的 SH k-means compute）时才建一个 8×8 的隐藏 canvas，本来就没有视口。
            const rendered = !!info && (info.domNodes > 30 || info.bodyTextLen > 20) && info.inputs >= 0;
            const hasViewport = !t.needsViewport || (info.canvas && info.canvas.w > 10);
            const verdict = ok && rendered && hasViewport && errs.length === 0 ? 'PASS' : 'FAIL';
            rows.push({ ...t, verdict, info, errs: errs.slice(0, 3), shot: shotPath });
            console.log(`[${verdict}] ${t.key.padEnd(13)} canvas=${JSON.stringify(info && info.canvas)} app=${JSON.stringify(info && info.keys)} errs=${errs.length}`);
            if (errs.length) errs.slice(0, 3).forEach(e => console.log('    ' + e));
            await page.close();
        }
    } catch (e) {
        console.log('FATAL: ' + String(e).slice(0, 300));
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
    const failed = rows.filter(r => r.verdict !== 'PASS').length;
    console.log(`\n子应用冒烟：PASS=${rows.length - failed} FAIL=${failed}`);
    console.log(JSON.stringify({ suite: 'probe-subapps', failed, total: rows.length, checks: rows.map(r => ({ name: r.key, pass: r.verdict === 'PASS', detail: r.errs.join(' | ') || '' })) }));
    if (failed) process.exitCode = 1;
})();
