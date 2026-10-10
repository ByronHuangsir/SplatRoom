// 成品视频"动得不匀"的体检：把视频放进浏览器解码，逐帧量内容位移（不需要 ffmpeg）。
//
// 为什么需要它：容器时间轴可以是**完全均匀**的（本仓库的导出按帧序号打时间戳，
// `stts` 必然均匀，用 docs/probes/mp4-timing.cjs 可以证明），于是"一卡一卡"只可能出在
// **画面内容**上 —— 相机转得忽快忽慢。这个工具就是量这件事：
//   · 逐帧 mediaTime 的间隔 ⇒ 有没有丢帧/重复帧（呈现帧数应等于文件帧数、跳变为 0）；
//   · 逐帧画面差（缩到 192x108 比较）⇒ 恒定速度的旋转，这个值应当**基本恒定**，
//     忽大忽小就是顿挫（实测用户成品：稳定 ~19、间歇掉到 ~10.5，CV 30.6%）。
//
// 用 `<video>` + requestVideoFrameCallback 并把播放速率降到 0.25x，保证 4K 软件解码跟得上、
// 每一帧都被回调到（rVFC 的 mediaTime 同时证明了没有跳帧）。
//
// ⚠️ 待测视频必须先放进静态服务器可访问的目录（默认 http://localhost:3621 服务 dist/）。
//
// usage: node docs/probes/video-motion.cjs <video-name-in-dist.mp4> [url] [playbackRate]
const puppeteer = require('puppeteer-core');
const { BROWSER_PATH: EDGE, launchPatched } = require('../../docs/verify/lib/browser.cjs');

const MP4 = process.argv[2];
const URL = process.argv[3] || 'http://localhost:3621/';
const RATE = Number(process.argv[4] || 0.25);
if (!MP4) {
    console.error('usage: node docs/probes/video-motion.cjs <video-name-in-dist.mp4> [url] [playbackRate]');
    process.exit(2);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const browser = await launchPatched(puppeteer, {
        executablePath: EDGE,
        headless: 'new',
        protocolTimeout: 1800000,
        args: ['--no-sandbox', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 800, height: 600 });
        await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await sleep(1000);

        const out = await page.evaluate(async (opts) => {
            const video = document.createElement('video');
            video.src = './' + opts.src;
            video.muted = true;
            video.playsInline = true;
            video.preload = 'auto';
            document.body.appendChild(video);
            await new Promise((res, rej) => {
                video.onloadedmetadata = () => res();
                video.onerror = () => rej(new Error('load error ' + (video.error && video.error.code)));
                setTimeout(() => rej(new Error('metadata timeout')), 60000);
            });
            const meta = { duration: video.duration, w: video.videoWidth, h: video.videoHeight };

            const CW = 192, CH = 108;
            const canvas = document.createElement('canvas');
            canvas.width = CW; canvas.height = CH;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            const frames = [];
            let prev = null;
            let skipped = 0;

            const onFrame = (now, md) => {
                ctx.drawImage(video, 0, 0, CW, CH);
                const px = ctx.getImageData(0, 0, CW, CH).data;
                let diff = 0;
                if (prev) {
                    for (let i = 0; i < px.length; i += 4) {
                        diff += Math.abs(px[i] - prev[i]) + Math.abs(px[i + 1] - prev[i + 1]) + Math.abs(px[i + 2] - prev[i + 2]);
                    }
                    diff = diff / (CW * CH) / 3;
                }
                if (frames.length && md.mediaTime - frames[frames.length - 1].mediaTime > 1.5 / 30) skipped++;
                frames.push({ mediaTime: +md.mediaTime.toFixed(5), diff: +diff.toFixed(3) });
                prev = px;
                if (!video.ended && video.currentTime < video.duration - 1e-3) video.requestVideoFrameCallback(onFrame);
            };

            video.playbackRate = opts.rate;
            video.requestVideoFrameCallback(onFrame);
            await video.play();
            const t0 = performance.now();
            while (!video.ended && performance.now() - t0 < 1000000) {
                await new Promise(r => setTimeout(r, 250));
                if (video.currentTime >= video.duration - 1e-3) break;
            }
            return { meta, frames, skipped, playbackMs: Math.round(performance.now() - t0) };
        }, { src: MP4, rate: RATE });

        const diffs = out.frames.slice(1).map(f => f.diff);
        const ds = [...diffs].sort((a, b) => a - b);
        const mean = diffs.reduce((a, b) => a + b, 0) / (diffs.length || 1);
        const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mean) ** 2, 0) / (diffs.length || 1));
        const q = (arr, p) => arr.length ? +arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(3) : null;
        const mtDel = [];
        for (let i = 1; i < out.frames.length; i++) mtDel.push(+(out.frames[i].mediaTime - out.frames[i - 1].mediaTime).toFixed(5));

        console.log(JSON.stringify({
            meta: out.meta,
            presentedFrames: out.frames.length,
            mediaTimeJumps: out.skipped,
            distinctMediaTimeDeltas: new Set(mtDel).size,
            mediaTimeDeltaSample: [...new Set(mtDel)].slice(0, 5),
            perFrameMotion: {
                min: q(ds, 0), p05: q(ds, 0.05), p50: q(ds, 0.5), p95: q(ds, 0.95), max: q(ds, 1),
                mean: +mean.toFixed(3),
                // 恒定速度旋转的体检指标：CV 越小越匀。实测用户"顿挫"成品 = 30.6%
                cvPct: +(sd / mean * 100).toFixed(1),
                zeroMotionFrames: diffs.filter(d => d < 0.01).length
            },
            first40: diffs.slice(0, 40).map(d => +d.toFixed(2))
        }, null, 2));
    } catch (e) {
        console.log(JSON.stringify({ fatal: String(e).slice(0, 400) }, null, 2));
    } finally {
        await browser.close();
    }
})();
