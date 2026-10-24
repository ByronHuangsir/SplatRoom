const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE , launchPatched: _launchPatched } = require('./lib/browser.cjs');
// ⚠️ 2026-10-15：默认地址原来是**线上部署**的 agentos-app.net/?mode=merge，
//   批量运行器 `run-all-suites.cjs` 一跑就会去打线上环境（既慢又与本地代码无关）。
//   改成默认本地；要查线上时显式传 URL。
//   另：本脚本只打印采样结果、不做 PASS/FAIL 断言 ⇒ 批量里判为 UNKNOWN 属正常，需人工看中心像素。
const URL = process.argv[2] || 'http://localhost:3100/?mode=merge';

(async () => {
  const browser = await _launchPatched(puppeteer, {
    executablePath: EDGE, headless: 'new',
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    const logs = [];
    page.on('pageerror', e => errors.push(String(e).slice(0, 400)));
    page.on('console', m => { const t = m.text(); if (m.type() === 'error' || t.includes('merge')) logs.push(t.slice(0, 300)); });
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 90000 }).catch(e => errors.push('goto: ' + e.message));
    await new Promise(r => setTimeout(r, 6000));

    // 截图判断是否黑屏
    const shot = await page.screenshot({ encoding: 'binary' });
    // 采样截图中心区域颜色（判断是否纯黑）
    const centerPx = await page.evaluate(() => {
      const c = document.querySelector('canvas');
      if (!c) return 'NO_CANVAS';
      try {
        const g = c.getContext('webgl2') || c.getContext('webgl');
        if (!g) return 'NO_GL';
        const px = new Uint8Array(4);
        g.readPixels(Math.floor(c.width/2), Math.floor(c.height/2), 1, 1, g.RGBA, g.UNSIGNED_BYTE, px);
        return `rgba(${px[0]},${px[1]},${px[2]},${px[3]})`;
      } catch (e) { return 'READ_ERR:' + String(e).slice(0,80); }
    }).catch(e => 'EVAL:' + String(e).slice(0,80));

    const ui = await page.evaluate(() => ({
      canvas: !!document.querySelector('canvas'),
      mergePanel: !!document.querySelector('.merge-panel'),
      viewCube: !!document.getElementById('merge-view-cube'),
      viewBtns: !!document.getElementById('merge-view-btns')
    })).catch(e => ({ err: String(e) }));

    console.log('shot bytes:', shot.length);
    console.log('centerPixel:', centerPx);
    console.log('ui:', JSON.stringify(ui));
    console.log('pageerrors:', errors.slice(0, 8));
    console.log('console:', logs.slice(0, 10));
  } finally {
    await browser.close();
  }
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
