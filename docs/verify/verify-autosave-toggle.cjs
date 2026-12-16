// Regression for the auto-save on/off preference:
//   - the Settings panel exposes an "Auto Save" toggle;
//   - turning it off prevents automatic writes (including after a new import);
//   - the choice is stored in the normal preferences blob;
//   - turning it back on catches up and writes the pending project;
//   - manual saving is left untouched.
//
// usage: node docs/verify/verify-autosave-toggle.cjs [url] [model]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('./lib/browser.cjs');

const TARGET = process.argv[2] || 'http://localhost:3100/?gpu=webgpu';
const MODEL = process.argv[3] || 'test-model.ply';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const autosaveFile = (page) => page.evaluate(async () => {
    try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('autosave', { create: false });
        const file = await (await dir.getFileHandle('default.ssproj')).getFile();
        return { exists: true, size: file.size, modified: file.lastModified };
    } catch {
        return { exists: false, size: 0, modified: 0 };
    }
});

const readToggle = (page) => page.evaluate(() => {
    const row = document.getElementById('settings-autosave-row');
    const toggle = document.getElementById('settings-autosave-toggle');
    let stored = null;
    try {
        stored = JSON.parse(window.localStorage.getItem('splatroom:preferences') || 'null');
    } catch { /* ignore */ }
    return {
        row: !!row,
        label: row?.querySelector('.settings-panel-row-label')?.textContent?.trim() ?? '',
        toggle: !!toggle,
        ticked: !!toggle?.classList.contains('pcui-boolean-input-ticked'),
        panelOpen: !!document.querySelector('#settings-panel') && !document.querySelector('#settings-panel').classList.contains('pcui-hidden'),
        enabled: window.scene?.events?.invoke('doc.autosaveEnabled'),
        dirty: window.scene?.events?.invoke('scene.dirty'),
        stored
    };
});

const setPanel = (page, visible) => page.evaluate((v) => {
    window.scene.events.fire('settingsPanel.setVisible', v);
}, visible);

const clickToggle = (page) => page.evaluate(() => {
    const toggle = document.getElementById('settings-autosave-toggle');
    if (!toggle) return { ok: false, reason: 'toggle not found' };
    toggle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    toggle.click();
    return { ok: true };
});

const waitForAutosave = async (page, predicate, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        last = await autosaveFile(page);
        if (predicate(last)) return last;
        await sleep(250);
    }
    return last;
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
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        page.on('pageerror', (e) => errors.push('pageerror: ' + String(e?.stack ?? e).slice(0, 800)));
        page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 400)); });
        page.on('dialog', async (d) => { try { await d.accept(); } catch { /* ignore */ } });

        await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1500);
        await sleep(1800);

        const startupAutosave = await autosaveFile(page);
        check('app startup with no model does not write an empty autosave',
            startupAutosave.exists === false,
            JSON.stringify(startupAutosave));

        const initial = await readToggle(page);
        check('auto-save is on by default', initial.enabled === true, JSON.stringify(initial));
        check('a fresh startup is not marked as dirty', initial.dirty === false, String(initial.dirty));
        check('Settings panel exposes the auto-save row', initial.row && initial.toggle && initial.label.length > 0, JSON.stringify(initial));

        await setPanel(page, true);
        await sleep(500);
        const opened = await readToggle(page);
        check('Settings panel opens with the auto-save switch in the on state',
            opened.panelOpen && opened.ticked && opened.enabled === true,
            JSON.stringify(opened));

        const offClick = await clickToggle(page);
        await sleep(500);
        const off = await readToggle(page);
        check('clicking the switch turns auto-save off',
            offClick.ok && off.toggle && !off.ticked && off.enabled === false,
            JSON.stringify({ offClick, off }));

        const storedOff = off.stored?.values?.['doc.autosaveEnabled'];
        check('the off choice is persisted in the preferences blob',
            storedOff === false,
            JSON.stringify(off.stored));

        await setPanel(page, false);
        await sleep(300);

        // The stored preference must survive a reload. The switch and the
        // effective behavior must both come up in the off state.
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction('!!window.scene', { timeout: 120000, polling: 500 });
        await sleep(1200);
        const reloaded = await readToggle(page);
        check('auto-save off persists across a reload',
            reloaded.enabled === false && reloaded.ticked === false &&
            reloaded.stored?.values?.['doc.autosaveEnabled'] === false,
            JSON.stringify(reloaded));

        const beforeImport = await autosaveFile(page);

        // Import while auto-save is off. The import is a real document change.
        await page.evaluate(async (m) => {
            const buf = await (await fetch('./' + m)).arrayBuffer();
            await window.scene.events.invoke('import', [{ filename: m, contents: new File([buf], m) }]);
        }, MODEL);
        await page.waitForFunction("window.scene.getElementsByType('splat').length > 0", { timeout: 180000, polling: 300 });
        await sleep(5000);
        const afterImport = await autosaveFile(page);
        const noAutosave = { beforeImport, afterImport };
        check('no automatic write happens while auto-save is off (even after an import)',
            !afterImport.exists ||
            (beforeImport.exists && beforeImport.size === afterImport.size && beforeImport.modified === afterImport.modified),
            JSON.stringify(noAutosave));
        const dirtyAfterImport = await page.evaluate(() => window.scene.events.invoke('scene.dirty'));
        check('an import still marks the project dirty while auto-save is off',
            dirtyAfterImport === true,
            String(dirtyAfterImport));

        // Turn it back on: the pending serialized change must catch up.
        await setPanel(page, true);
        await sleep(400);
        const onClick = await clickToggle(page);
        await sleep(500);
        const on = await readToggle(page);
        check('clicking the switch turns auto-save back on',
            onClick.ok && on.ticked && on.enabled === true,
            JSON.stringify({ onClick, on }));
        await setPanel(page, false);

        const written = await waitForAutosave(page, (f) => f.exists && f.size > 0, 20000);
        check('re-enabling auto-save catches up and writes the pending project',
            written.exists && written.size > 0,
            JSON.stringify(written));

        const storedOn = (await readToggle(page)).stored?.values?.['doc.autosaveEnabled'];
        check('the on choice is persisted in the preferences blob',
            storedOn === true,
            JSON.stringify(storedOn));

        // manual save still works with auto-save off: click the top quick-save
        // button after stubbing the picker to an OPFS handle.
        await setPanel(page, true);
        await sleep(300);
        await clickToggle(page);
        await sleep(300);
        await setPanel(page, false);
        const manual = await page.evaluate(async () => {
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle('manual-test.ssproj', { create: true });
            window.showSaveFilePicker = async () => handle;
            const button = document.querySelector('#menu-bar-options .menu-save');
            button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
                const size = (await handle.getFile()).size;
                if (size > 0) return { ok: true, size };
                await new Promise(r => setTimeout(r, 150));
            }
            return { ok: false, size: 0 };
        });
        check('manual save still works while auto-save is off', manual.ok && manual.size > 0, JSON.stringify(manual));
        await sleep(500);
        const dirtyAfterManualSave = await page.evaluate(() => window.scene.events.invoke('scene.dirty'));
        check('a successful manual save clears the unsaved marker',
            dirtyAfterManualSave === false,
            String(dirtyAfterManualSave));

        // Turning auto-save off immediately after a change must cancel the
        // already-scheduled write, not just prevent future scheduling.
        const beforeCancel = await page.evaluate(async () => {
            const root = await navigator.storage.getDirectory();
            const file = await (await root.getFileHandle('manual-test.ssproj')).getFile();
            return { size: file.size, modified: file.lastModified };
        });
        const cancel = await page.evaluate(() => {
            const events = window.scene.events;
            events.fire('doc.setAutosave', true);
            events.fire('timeline.setFrames', 91);
            events.fire('doc.setAutosave', false);
            return { enabled: events.invoke('doc.autosaveEnabled') };
        });
        await sleep(5000);
        const afterCancel = await page.evaluate(async () => {
            const root = await navigator.storage.getDirectory();
            const file = await (await root.getFileHandle('manual-test.ssproj')).getFile();
            return { size: file.size, modified: file.lastModified };
        });
        check('switching auto-save off cancels an already-scheduled write',
            cancel.enabled === false &&
            beforeCancel.size === afterCancel.size &&
            beforeCancel.modified === afterCancel.modified,
            JSON.stringify({ cancel, beforeCancel, afterCancel }));

        check('no unexpected page errors', errors.length === 0, errors.slice(0, 4).join(' | '));

        out = { startupAutosave, initial, opened, off, storedOff, reloaded, noAutosave, dirtyAfterImport, on, written, storedOn, manual, dirtyAfterManualSave, cancel, beforeCancel, afterCancel, checks, failed: checks.filter(c => !c.pass).length, errors };
    } catch (e) {
        out = { fatal: String(e && e.stack || e).slice(0, 1200), checks, failed: checks.filter(c => !c.pass).length + 1, errors };
    } finally {
        await browser.close();
    }
    console.log(JSON.stringify(out, null, 2));
    if (out.failed > 0) process.exitCode = 1;
})();
