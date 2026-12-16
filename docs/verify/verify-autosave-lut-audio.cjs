// Regression for the V4.1 save/autosave feature set:
//   - top-menu quick-save button at the very front;
//   - external .cube LUT import, applied to both the viewport final pass and
//     the export/readback copy path;
//   - camera keyframe / effects / audio / LUT persisted in the project;
//   - autosave back to the bound .ssproj, and a private OPFS autosave for
//     unsaved projects that can be restored after a page reload.
//
// usage: node docs/verify/verify-autosave-lut-audio.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');
const { decodePng } = require('./lib/png.cjs');

const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 2x2x2 LUT that inverts RGB. Red varies fastest inside each blue slice.
const LUT_TEXT = `TITLE "Invert Test"
LUT_3D_SIZE 2
DOMAIN_MIN 0 0 0
DOMAIN_MAX 1 1 1
1 1 1
0 1 1
1 0 1
0 0 1
1 1 0
0 1 0
1 0 0
0 0 0
`;

const screenshotDiff = (before, after) => {
    const channels = before.channels;
    const n = Math.min(before.data.length, after.data.length);
    let changed = 0;
    let total = 0;
    let sum = 0;
    for (let i = 0; i < n; i += channels) {
        const dr = Math.abs(before.data[i] - after.data[i]);
        const dg = Math.abs(before.data[i + 1] - after.data[i + 1]);
        const db = Math.abs(before.data[i + 2] - after.data[i + 2]);
        if (Math.max(dr, dg, db) > 8) changed++;
        sum += dr + dg + db;
        total++;
    }
    return { changedPct: +(changed / Math.max(1, total) * 100).toFixed(2), meanAbsDiff: +(sum / Math.max(1, total * 3)).toFixed(2) };
};

const installPageHelpers = async (page, lutText) => {
    await page.evaluate((text) => {
        const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));

        const makeWavFile = (name, freq = 440, seconds = 0.25) => {
            const sampleRate = 44100;
            const frames = Math.floor(sampleRate * seconds);
            const bytes = new ArrayBuffer(44 + frames * 2);
            const view = new DataView(bytes);
            const writeString = (offset, value) => {
                for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
            };
            writeString(0, 'RIFF');
            view.setUint32(4, 36 + frames * 2, true);
            writeString(8, 'WAVE');
            writeString(12, 'fmt ');
            view.setUint32(16, 16, true);
            view.setUint16(20, 1, true);
            view.setUint16(22, 1, true);
            view.setUint32(24, sampleRate, true);
            view.setUint32(28, sampleRate * 2, true);
            view.setUint16(32, 2, true);
            view.setUint16(34, 16, true);
            writeString(36, 'data');
            view.setUint32(40, frames * 2, true);
            for (let i = 0; i < frames; i++) {
                const s = Math.sin(Math.PI * 2 * freq * i / sampleRate) * 0.25;
                view.setInt16(44 + i * 2, Math.round(s * 0x7fff), true);
            }
            return new File([bytes], name, { type: 'audio/wav' });
        };

        const makeLutFile = (name = 'invert-test.cube') => new File([text], name, { type: 'text/plain' });

        const summary = () => {
            const events = window.scene.events;
            const clips = events.invoke('audio.clips') || [];
            return {
                splats: window.scene.getElementsByType('splat').length,
                timeline: {
                    frames: events.invoke('timeline.frames'),
                    frameRate: events.invoke('timeline.frameRate')
                },
                allUserKeys: events.invoke('track.allUserKeys'),
                effects: events.invoke('effects.getState'),
                lut: events.invoke('colorLut.getState'),
                clips: clips.map(c => ({
                    id: c.id,
                    name: c.name,
                    track: c.track,
                    startFrame: c.startFrame,
                    trimStart: c.trimStart,
                    trimEnd: c.trimEnd,
                    fadeIn: c.fadeIn,
                    fadeOut: c.fadeOut,
                    duration: c.buffer?.duration
                }))
            };
        };

        const addRestState = async ({ keyFrame = 10, audioName = 'tone.wav' } = {}) => {
            const events = window.scene.events;
            events.fire('timeline.setFrames', 120);
            events.fire('timeline.setFrameRate', 24);
            events.fire('timeline.setFrame', 0);

            // Camera track keyframe.
            events.fire('track.addKey', { frame: keyFrame });

            // Intro + outro effect layers with non-default clip/range/preset/easing.
            events.fire('effects.setEnabled', 'intro', true);
            events.fire('effects.setClip', 'intro', 0, 20);
            events.fire('effects.setPreset', 'intro', 'ripple');
            events.fire('effects.setEasingIn', 'intro', false);
            events.fire('effects.setEnabled', 'outro', true);
            events.fire('effects.setPreset', 'outro', 'drift');
            events.fire('effects.setEasingOut', 'outro', false);

            // A real encoded audio clip, then non-default timeline placement/trim/fades.
            events.fire('audio.import', 'music', makeWavFile(audioName, 660));
            const deadline = Date.now() + 15000;
            let clip = null;
            while (Date.now() < deadline) {
                const clips = events.invoke('audio.clips') || [];
                clip = clips.find(c => c.name === audioName.replace(/\.[^.]+$/, '')) ?? null;
                if (clip) break;
                await sleep2(100);
            }
            if (clip) {
                events.fire('audio.setPosition', clip.id, 7);
                events.fire('audio.setTrim', clip.id, 0.02, 0.2);
                events.fire('audio.setFade', clip.id, 'in', 0.05);
                events.fire('audio.setFade', clip.id, 'out', 0.08);
            }
            await sleep2(150);
            return clip ? { id: clip.id, name: clip.name } : null;
        };

        window.__srTest = { makeWavFile, makeLutFile, addRestState, summary };
    }, lutText);
};

const importModel = async (page) => {
    await page.evaluate(async (m) => {
        const buf = await (await fetch('./' + m)).arrayBuffer();
        await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
    }, MODEL);
    await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 180000, polling: 300 });
    await sleep(1800);
};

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
    let page = null;

    try {
        page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e?.stack ?? e).slice(0, 800)));
        page.on('console', (m) => {
            if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300));
        });
        page.on('dialog', async (dialog) => {
            try { await dialog.accept(); } catch { /* already handled */ }
        });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        const errorCounts = { afterBoot: errors.length };

        await installPageHelpers(page, LUT_TEXT);

        // 1. Top-menu quick-save button must be the very first menu-bar item.
        const menu = await page.evaluate(() => {
            const options = document.getElementById('menu-bar-options');
            const first = options?.firstElementChild;
            return {
                firstClass: first?.className ?? '',
                firstTitle: first?.getAttribute('title') ?? '',
                firstAria: first?.getAttribute('aria-label') ?? ''
            };
        });
        check('quick-save button is the first item in the top menu bar',
            /menu-save/.test(menu.firstClass) && menu.firstTitle.length > 0 && menu.firstAria.length > 0,
            JSON.stringify(menu));

        await importModel(page);
        errorCounts.afterModel = errors.length;

        // Baseline viewport screenshot before the LUT changes the final pass.
        const clip = await page.evaluate(() => {
            const r = document.querySelector('canvas').getBoundingClientRect();
            return {
                x: Math.round(r.x + r.width * 0.25),
                y: Math.round(r.y + r.height * 0.2),
                width: Math.round(r.width * 0.5),
                height: Math.round(r.height * 0.6)
            };
        });
        const shotBefore = decodePng(Buffer.from(await page.screenshot({ type: 'png', clip })));

        // 2. Offscreen/export path: capture before, import the test LUT, capture after.
        const lutTest = await page.evaluate(async () => {
            const events = window.scene.events;
            const before = await events.invoke('render.offscreen', 128, 128);
            const result = await events.invoke('colorLut.import', window.__srTest.makeLutFile());
            await new Promise(r => setTimeout(r, 100));
            const after = await events.invoke('render.offscreen', 128, 128);

            let opaque = 0;
            let changed = 0;
            let sum = 0;
            for (let i = 0; i < before.length; i += 4) {
                const visible = before[i + 3] > 8 || after[i + 3] > 8;
                if (visible) {
                    opaque++;
                    const dr = Math.abs(before[i] - after[i]);
                    const dg = Math.abs(before[i + 1] - after[i + 1]);
                    const db = Math.abs(before[i + 2] - after[i + 2]);
                    if (Math.max(dr, dg, db) > 8) changed++;
                    sum += dr + dg + db;
                }
            }
            return {
                result,
                state: events.invoke('colorLut.getState'),
                opaque,
                changedPct: +(changed / Math.max(1, opaque) * 100).toFixed(2),
                meanAbsDiff: +(sum / Math.max(1, opaque * 3)).toFixed(2)
            };
        });
        check('external .cube LUT imports and reports loaded state',
            lutTest.result?.ok === true && lutTest.state?.loaded === true && lutTest.state?.name === 'invert-test',
            JSON.stringify({ result: lutTest.result, state: lutTest.state }));
        check('LUT changes the export/readback copy path',
            lutTest.opaque > 0 && lutTest.changedPct > 5 && lutTest.meanAbsDiff > 5,
            JSON.stringify({ opaque: lutTest.opaque, changedPct: lutTest.changedPct, meanAbsDiff: lutTest.meanAbsDiff }));

        await sleep(500);
        const shotAfter = decodePng(Buffer.from(await page.screenshot({ type: 'png', clip })));
        const viewportDiff = screenshotDiff(shotBefore, shotAfter);
        check('LUT changes the viewport final pass',
            viewportDiff.changedPct > 5 && viewportDiff.meanAbsDiff > 2,
            JSON.stringify(viewportDiff));
        errorCounts.afterLut = errors.length;

        const lutExport = await page.evaluate(async (expectedText) => {
            const events = window.scene.events;
            let captured = null;
            const originalClick = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {
                captured = { href: this.href, download: this.download };
            };
            try {
                const ok = await events.invoke('colorLut.export');
                let text = null;
                if (captured) {
                    text = await (await fetch(captured.href)).text();
                }
                return {
                    ok,
                    download: captured?.download ?? '',
                    matches: text === expectedText,
                    length: text?.length ?? 0
                };
            } finally {
                HTMLAnchorElement.prototype.click = originalClick;
            }
        }, LUT_TEXT);
        check('LUT export round-trips the imported .cube text',
            lutExport.ok === true && lutExport.download.endsWith('.cube') && lutExport.matches === true,
            JSON.stringify(lutExport));

        // 3. Populate camera track + effects + audio, then verify state is present.
        await page.evaluate(async () => {
            await window.__srTest.addRestState({ keyFrame: 10, audioName: 'first-tone.wav' });
        });
        errorCounts.afterRestState = errors.length;
        const firstState = await page.evaluate(() => window.__srTest.summary());
        check('camera keyframe, effects, audio, timeline and LUT are present before saving',
            firstState.splats > 0 &&
            firstState.timeline.frames === 120 &&
            firstState.timeline.frameRate === 24 &&
            JSON.stringify(firstState.allUserKeys).includes('10') &&
            firstState.effects?.intro?.enabled === true &&
            firstState.effects?.intro?.presetId === 'ripple' &&
            firstState.effects?.intro?.end === 20 &&
            firstState.effects?.outro?.enabled === true &&
            firstState.effects?.outro?.presetId === 'drift' &&
            firstState.effects?.outro?.easingOut === false &&
            firstState.lut?.loaded === true &&
            firstState.clips.length === 1 &&
            firstState.clips[0].name === 'first-tone',
            JSON.stringify(firstState));

        // 4. Click the top menu save button with a real OPFS file handle stub.
        const saveResult = await page.evaluate(async (filename) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle(filename, { create: true });
            let permission = 'missing';
            try {
                permission = typeof handle.queryPermission === 'function' ?
                    await handle.queryPermission({ mode: 'readwrite' }) : 'no-method';
            } catch (e) {
                permission = 'error:' + e.name;
            }
            window.showSaveFilePicker = async () => handle;
            const events = window.scene.events;
            document.querySelector('.menu-save').click();
            const deadline = Date.now() + 180000;
            let name = null;
            while (Date.now() < deadline) {
                name = events.invoke('doc.name');
                if (name === filename) break;
                await sleep2(100);
            }
            const file = await handle.getFile();
            return { permission, name, bound: name === filename, size: file.size, lastModified: file.lastModified };
        }, 'menu-save-test.ssproj');
        check('quick-save button saves the project to the chosen file',
            saveResult.bound && saveResult.size > 0,
            JSON.stringify(saveResult));
        errorCounts.afterMenuSave = errors.length;

        // 5. With a bound project handle, a new edit must autosave back into that file.
        const currentFileAutosave = await page.evaluate(async (previousSize) => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const events = window.scene.events;
            events.fire('audio.import', 'voice', window.__srTest.makeWavFile('second-tone.wav', 880));
            const clipDeadline = Date.now() + 15000;
            while (Date.now() < clipDeadline) {
                const clips = events.invoke('audio.clips') || [];
                if (clips.length >= 2) break;
                await sleep2(100);
            }
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle('menu-save-test.ssproj');
            let size = 0;
            let modified = 0;
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
                const file = await handle.getFile();
                if (file.size > previousSize) {
                    size = file.size;
                    modified = file.lastModified;
                    break;
                }
                await sleep2(250);
            }
            let defaultSize = 0;
            try {
                const dir = await root.getDirectoryHandle('autosave');
                const file = await (await dir.getFileHandle('default.ssproj')).getFile();
                defaultSize = file.size;
            } catch { /* no private autosave */ }
            return { clipCount: (events.invoke('audio.clips') || []).length, sizeBefore: previousSize, sizeAfter: size, modified, defaultSize };
        }, saveResult.size);
        check('editing a bound project autosaves back into the same .ssproj',
            currentFileAutosave.clipCount >= 2 && currentFileAutosave.sizeAfter > currentFileAutosave.sizeBefore,
            JSON.stringify(currentFileAutosave));
        errorCounts.afterCurrentAutosave = errors.length;

        // 6. A fresh app page (same origin/profile, no bound project file)
        // simulates the next launch of an unsaved project. Let autosave write
        // the private OPFS copy, then reload that page and restore it through
        // the startup prompt.
        await page.close();
        page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e?.stack ?? e).slice(0, 800)));
        page.on('console', (m) => {
            if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300));
        });
        page.on('dialog', async (dialog) => {
            try { await dialog.accept(); } catch { /* already handled */ }
        });
        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        errorCounts.afterSecondBoot = errors.length;
        await installPageHelpers(page, LUT_TEXT);
        await importModel(page);
        await page.evaluate(async () => {
            await window.scene.events.invoke('colorLut.import', window.__srTest.makeLutFile());
            await window.__srTest.addRestState({ keyFrame: 20, audioName: 'final-tone.wav' });
        });

        const privateAutosave = await page.evaluate(async () => {
            const sleep2 = (ms) => new Promise(r => setTimeout(r, ms));
            const root = await navigator.storage.getDirectory();
            let size = 0;
            let modified = 0;
            const deadline = Date.now() + 25000;
            while (Date.now() < deadline) {
                try {
                    const dir = await root.getDirectoryHandle('autosave');
                    const file = await (await dir.getFileHandle('default.ssproj')).getFile();
                    if (file.size > 0) {
                        size = file.size;
                        modified = file.lastModified;
                        break;
                    }
                } catch { /* not written yet */ }
                await sleep2(250);
            }
            if (size > 0) await sleep2(1200);
            return { size, modified };
        });
        check('an unsaved project creates the private default autosave',
            privateAutosave.size > 0,
            JSON.stringify(privateAutosave));
        errorCounts.afterPrivateAutosave = errors.length;

        // Trigger the page reload. The app should offer to restore the private
        // autosave; click its first custom button (Restore).
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction(
            () => document.querySelectorAll('#popup-custom-buttons .popup-button').length >= 2,
            { timeout: 120000, polling: 250 }
        );
        const restorePopup = await page.evaluate(() => {
            return {
                header: document.querySelector('#popup-header')?.textContent ?? '',
                text: document.querySelector('#popup-text')?.textContent ?? '',
                buttons: [...document.querySelectorAll('#popup-custom-buttons .popup-button')].map(b => b.textContent)
            };
        });
        errorCounts.afterReload = errors.length;
        await page.evaluate(() => {
            document.querySelectorAll('#popup-custom-buttons .popup-button')[0].click();
        });
        await page.waitForFunction(() => {
            const s = window.scene;
            if (!s) return false;
            const events = s.events;
            const clips = events.invoke('audio.clips') || [];
            return s.getElementsByType('splat').length > 0 &&
                clips.length > 0 &&
                events.invoke('colorLut.getState')?.loaded === true &&
                events.invoke('effects.getState')?.intro?.enabled === true;
        }, { timeout: 180000, polling: 300 });
        await sleep(1200);

        const restored = await page.evaluate(() => {
            const events = window.scene.events;
            const clips = events.invoke('audio.clips') || [];
            return {
                splats: window.scene.getElementsByType('splat').length,
                timeline: {
                    frames: events.invoke('timeline.frames'),
                    frameRate: events.invoke('timeline.frameRate')
                },
                allUserKeys: events.invoke('track.allUserKeys'),
                effects: events.invoke('effects.getState'),
                lut: events.invoke('colorLut.getState'),
                clips: clips.map(c => ({
                    name: c.name,
                    track: c.track,
                    startFrame: c.startFrame,
                    trimStart: c.trimStart,
                    trimEnd: c.trimEnd,
                    fadeIn: c.fadeIn,
                    fadeOut: c.fadeOut
                }))
            };
        });
        check('startup offers the private autosave for restoration',
            restorePopup.buttons.length === 2 && !restorePopup.text.includes('{time}'),
            JSON.stringify(restorePopup));
        check('restored project contains camera keyframe, effects, timeline, LUT and audio',
            restored.splats > 0 &&
            restored.timeline.frames === 120 &&
            restored.timeline.frameRate === 24 &&
            JSON.stringify(restored.allUserKeys).includes('20') &&
            restored.effects?.intro?.enabled === true &&
            restored.effects?.intro?.presetId === 'ripple' &&
            restored.effects?.intro?.end === 20 &&
            restored.effects?.intro?.easingIn === false &&
            restored.effects?.outro?.enabled === true &&
            restored.effects?.outro?.presetId === 'drift' &&
            restored.effects?.outro?.easingOut === false &&
            restored.lut?.loaded === true &&
            restored.lut?.name === 'invert-test' &&
            restored.lut?.enabled === true &&
            restored.clips.length === 1 &&
            restored.clips[0].name === 'final-tone' &&
            restored.clips[0].track === 'music' &&
            restored.clips[0].startFrame === 7 &&
            Math.abs(restored.clips[0].trimStart - 0.02) < 1e-3 &&
            Math.abs(restored.clips[0].trimEnd - 0.2) < 1e-3 &&
            Math.abs(restored.clips[0].fadeIn - 0.05) < 1e-3 &&
            Math.abs(restored.clips[0].fadeOut - 0.08) < 1e-3,
            JSON.stringify(restored));
        errorCounts.afterRestore = errors.length;

        check('no unexpected page errors', errors.length === 0, errors.slice(0, 5).join(' | '));

        out = {
            menu,
            lutTest: { state: lutTest.state, opaque: lutTest.opaque, changedPct: lutTest.changedPct, meanAbsDiff: lutTest.meanAbsDiff },
            viewportDiff,
            lutExport,
            firstState,
            saveResult,
            currentFileAutosave,
            privateAutosave,
            restorePopup,
            restored,
            errorCounts,
            checks,
            failed: checks.filter(c => !c.pass).length,
            errors
        };
    } catch (e) {
        out = { fatal: String(e?.stack ?? e).slice(0, 2000), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        await browser.close();
    }

    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
