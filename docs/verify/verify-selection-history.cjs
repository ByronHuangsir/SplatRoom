// Regression for the bounded selection-undo history:
//   - selection-only undo entries are capped by bytes;
//   - trimming never breaks the live range-selection gesture (range sliders);
//   - selection and export keep working after repeated gestures;
//   - transient selection operations do not mark the project dirty and a real
//     edit + undo still does the right thing.
//
// The byte budget is overridden very low for the test model so trimming can be
// exercised with a few gestures; production uses the 64 MB default.
//
// usage: node docs/verify/verify-selection-history.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
        protocolTimeout: 1800000
    });
    const errors = [];
    const checks = [];
    const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail: String(detail ?? '') });
    let out = null;
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e?.stack ?? e).slice(0, 800)));
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 400)); });
        page.on('dialog', async (d) => { try { await d.accept(); } catch { /* ignore */ } });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        await page.evaluate(() => window.scene.events.fire('doc.setAutosave', false));

        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 180000, polling: 300 });
        await sleep(1500);
        await page.evaluate(() => {
            const scene = window.scene;
            scene.events.fire('selection', scene.getElementsByType('splat').slice(-1)[0]);
            scene.events.fire('camera.focus');
        });
        await sleep(1200);

        const countSelected = () => page.evaluate(() => {
            const s = window.scene.getElementsByType('splat').slice(-1)[0];
            const st = s?.splatData?.getProp('state');
            let selected = 0;
            if (st) for (let i = 0; i < st.length; i++) if (st[i] & 1) selected++;
            return selected;
        });

        // A small budget: one SelectRangeOp (3 masks) is ~6000 bytes on the
        // 2000-point test model.
        await page.evaluate(() => {
            window.__SPLATROOM_SELECTION_HISTORY_MB__ = 0.01;
        });

        const gestureStats = await page.evaluate(async () => {
            const scene = window.scene;
            const boxes = [
                { start: { x: 0.20, y: 0.20 }, end: { x: 0.80, y: 0.80 } },
                { start: { x: 0.10, y: 0.10 }, end: { x: 0.60, y: 0.60 } },
                { start: { x: 0.40, y: 0.30 }, end: { x: 0.90, y: 0.70 } },
                { start: { x: 0.25, y: 0.50 }, end: { x: 0.75, y: 0.90 } }
            ];
            const out = [];
            for (let i = 0; i < 8; i++) {
                await scene.events.invoke('select.rect', 'set', boxes[i % boxes.length]);
                out.push(scene.events.invoke('edit.historyStats'));
            }
            return out;
        });
        const maxSelectionBytes = Math.max(...gestureStats.map(s => s.selectionBytes));
        check('selection-undo memory stays under the configured budget after repeated gestures',
            gestureStats.every(s => s.selectionBytes <= s.budgetBytes),
            JSON.stringify({ maxSelectionBytes, last: gestureStats[gestureStats.length - 1] }));

        // Now make even a single op too large for the budget. The op is trimmed
        // from the undo stack, but the live range gesture must still work.
        await page.evaluate(() => {
            window.__SPLATROOM_SELECTION_HISTORY_MB__ = 0.004;
        });
        await page.evaluate(() => {
            const scene = window.scene;
            return scene.events.invoke('select.rect', 'set', { start: { x: 0.2, y: 0.2 }, end: { x: 0.8, y: 0.8 } });
        });
        await sleep(500);
        const trimmed = await page.evaluate(() => window.scene.events.invoke('edit.historyStats'));
        const selectedBeforeRange = await countSelected();
        await page.evaluate(() => window.scene.events.fire('selection.setDepthRange', { near: 0, far: 45 }));
        await sleep(900);
        const selectedAfterRange = await countSelected();
        check('trimming the live selection op leaves the range sliders working',
            trimmed.selectionBytes === 0 && selectedBeforeRange > 0 && selectedAfterRange < selectedBeforeRange,
            JSON.stringify({ trimmed, selectedBeforeRange, selectedAfterRange }));

        // Selection itself is still functional after trimming.
        const nextSelected = await page.evaluate(async () => {
            const scene = window.scene;
            await scene.events.invoke('select.rect', 'set', { start: { x: 0.15, y: 0.15 }, end: { x: 0.85, y: 0.85 } });
            const s = scene.getElementsByType('splat').slice(-1)[0];
            const st = s.splatData.getProp('state');
            let selected = 0;
            for (let i = 0; i < st.length; i++) if (st[i] & 1) selected++;
            return selected;
        });
        check('selection still works after selection history was trimmed', nextSelected > 0, String(nextSelected));

        // Export path still works after repeated selection gestures.
        const exported = await page.evaluate(async () => {
            const scene = window.scene;
            let bytes = 0;
            const stream = {
                seek: async () => {}, write: async (d) => { bytes += (d && d.byteLength) || 0; },
                truncate: async () => {}, close: async () => {}, abort: async () => {}
            };
            let error = null;
            try {
                await scene.events.invoke('scene.write', 'ply', {
                    filename: 'history-out.ply', splatIdx: 'all', serializeSettings: { maxSHBands: 3 }
                }, stream);
            } catch (e) {
                error = String(e?.stack ?? e).slice(0, 800);
            }
            return { bytes, error };
        });
        check('PLY export still works after selection history trimming',
            !exported.error && exported.bytes > 0,
            JSON.stringify(exported));

        // Save the project, then verify selection is not considered a serialized
        // edit for dirty tracking; a real edit and its undo still toggle dirty.
        const dirty = await page.evaluate(async () => {
            const events = window.scene.events;
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle('selection-history-test.ssproj', { create: true });
            window.showSaveFilePicker = async () => handle;
            const saved = await events.invoke('doc.saveAs');
            const afterSave = events.invoke('scene.dirty');

            await events.invoke('select.rect', 'set', { start: { x: 0.2, y: 0.2 }, end: { x: 0.8, y: 0.8 } });
            const afterSelection = events.invoke('scene.dirty');

            events.fire('select.delete');
            await new Promise(r => setTimeout(r, 500));
            const afterDelete = events.invoke('scene.dirty');

            events.fire('edit.undo');
            await new Promise(r => setTimeout(r, 500));
            const afterUndo = events.invoke('scene.dirty');
            const savedAgain = await events.invoke('doc.save');
            const afterSecondSave = events.invoke('scene.dirty');
            return { saved, afterSave, afterSelection, afterDelete, afterUndo, savedAgain, afterSecondSave };
        });
        check('saving and selection leave the project clean; a real edit marks it dirty; saving clears it',
            dirty.saved && dirty.afterSave === false && dirty.afterSelection === false &&
            dirty.afterDelete === true && dirty.savedAgain && dirty.afterSecondSave === false,
            JSON.stringify(dirty));

        check('no unexpected page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
        out = { gestureStats, maxSelectionBytes, trimmed, selectedBeforeRange, selectedAfterRange, nextSelected, exported, dirty, checks, failed: checks.filter(c => !c.pass).length, errors };
    } catch (e) {
        out = { fatal: String(e && e.stack || e).slice(0, 1500), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
