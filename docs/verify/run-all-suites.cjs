// 全量验证套件批处理 runner
//
// 目的：docs/verify/verify-*.cjs 有 70+ 个，逐个手跑不现实。本脚本：
//   · 并发 N 个（默认 2，避免多个 Edge 抢 GPU）
//   · 每个套件带超时（默认 240s），超时记 TIMEOUT
//   · 从 stdout 尾部找 JSON（套件惯例：最后打印 {"suite":...,"failed":N,...}），
//     找不到就退化到关键字（PASS/FAIL/✓/✗ / errors）判定
//   · 输出 markdown 汇总表 + 失败/超时清单，并落盘 _tmp/verify-all-<stamp>.md
//
// usage: node docs/verify/run-all-suites.cjs [baseUrl] [--jobs=2] [--timeout=240000] [--only=关键字]
//
// 退出码：全部 pass = 0，有 fail/timeout = 1

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const arg = (n, d) => { const h = process.argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : d; };
const BASE = process.argv[2] || 'http://localhost:3100/';
const JOBS = parseInt(arg('jobs', '2'), 10);
const TIMEOUT = parseInt(arg('timeout', '240000'), 10);
const ONLY = arg('only', '');

const DIR = __dirname;
// --only 支持逗号分隔的多个关键字（任一命中即跑），便于只复跑上一轮的非 PASS 项
const onlyKeys = ONLY ? ONLY.split(',').map(s => s.trim()).filter(Boolean) : [];
const files = fs.readdirSync(DIR)
    .filter(f => f.startsWith('verify-') && f.endsWith('.cjs'))
    .filter(f => onlyKeys.length === 0 || onlyKeys.some(k => f.includes(k)))
    .sort();

const runOne = (file) => new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [path.join(DIR, file), BASE], {
        cwd: path.join(DIR, '..', '..'),
        windowsHide: true
    });
    let out = '', err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, TIMEOUT);
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('close', (code) => {
        clearTimeout(timer);
        const ms = Date.now() - t0;
        // 判定：优先取 stdout 里最后一个 JSON（含 failed 字段）
        let failed = null, total = null, detail = '';
        const jsonCandidates = [];
        let depth = 0, start = -1;
        for (let i = 0; i < out.length; i++) {
            const c = out[i];
            if (c === '{') { if (depth === 0) start = i; depth++; }
            else if (c === '}') { depth--; if (depth === 0 && start >= 0) jsonCandidates.push(out.slice(start, i + 1)); }
        }
        for (let i = jsonCandidates.length - 1; i >= 0; i--) {
            try {
                const o = JSON.parse(jsonCandidates[i]);
                if (o && typeof o === 'object' && ('failed' in o)) {
                    failed = o.failed; total = o.total ?? o.checks?.length ?? null;
                    if (Array.isArray(o.checks)) detail = o.checks.filter(c => !c.pass).map(c => c.name + (c.detail ? ': ' + c.detail : '')).join(' | ');
                    if (!detail && Array.isArray(o.errors) && o.errors.length) detail = o.errors.join(' | ');
                    break;
                }
            } catch (e) { /* 试下一个 */ }
        }
        // 夹具缺失：套件 fetch 的模型不在 dist 里（404）。这不是功能失败，单列一类。
        const noFixture = /404|Not Found|net::ERR_|Failed to load resource|failed to fetch/i.test(out)
            && !/(test-model|cluster-test|floater)[^ ]*\.ply/i.test((out.match(/\b[\w-]+\.ply\b/) || [''])[0]);

        let verdict;
        if (killed) verdict = 'TIMEOUT';
        else if (failed !== null) verdict = failed === 0 ? 'PASS' : 'FAIL';
        else if (/\b(\d+)\s*\/\s*\1\s*(通过|passed)/.test(out)) verdict = 'PASS';       // "6/6 通过"
        else if (/^\s*ok\s/m.test(out) && !/not ok|FAIL/i.test(out)) verdict = 'PASS';  // "ok   xxx"
        else if (/✓\s*PASS|PASS：|PASS:/.test(out)) verdict = 'PASS';
        else if (/✗\s*FAIL|FAIL：|FAIL:|FATAL:/.test(out)) verdict = 'FAIL';
        else if (noFixture) verdict = 'NO-FIXTURE';
        else if (code !== 0) verdict = 'ERROR';
        else verdict = 'UNKNOWN';

        resolve({ file, verdict, failed, total, ms, code, detail: detail.slice(0, 300), tail: out.slice(-400).replace(/\s+/g, ' ') });
    });
});

(async () => {
    console.log(`# 全量验证套件  base=${BASE}  jobs=${JOBS}  timeout=${TIMEOUT}ms  套件数=${files.length}\n`);
    const results = [];
    const queue = files.slice();
    const workers = [];
    for (let i = 0; i < JOBS; i++) {
        workers.push((async () => {
            while (queue.length) {
                const f = queue.shift();
                const r = await runOne(f);
                results.push(r);
                console.log(`[${r.verdict.padEnd(7)}] ${(r.ms / 1000).toFixed(0).padStart(3)}s  ${r.file}${r.detail ? '  → ' + r.detail.slice(0, 160) : ''}`);
            }
        })());
    }
    await Promise.all(workers);

    results.sort((a, b) => a.file.localeCompare(b.file));
    const bad = results.filter(r => r.verdict !== 'PASS');
    const lines = [];
    lines.push(`| 套件 | 结果 | 耗时 | 说明 |`);
    lines.push(`|---|---|---|---|`);
    for (const r of results) {
        lines.push(`| ${r.file} | ${r.verdict} | ${(r.ms / 1000).toFixed(0)}s | ${(r.detail || '').replace(/\|/g, '/').slice(0, 120)} |`);
    }
    const md = [
        `# 全量验证套件结果（${new Date().toISOString().slice(0, 19).replace('T', ' ')}）`,
        ``,
        `- base = ${BASE}；套件 = ${results.length}；PASS = ${results.length - bad.length}；非 PASS = ${bad.length}`,
        ``,
        ...lines,
        ``,
        `## 非 PASS 清单`,
        ...bad.map(r => `- **${r.file}**（${r.verdict}）${r.detail ? ': ' + r.detail : ''}\n  - tail: ${r.tail.slice(0, 300)}`)
    ].join('\n');
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');
    const outPath = path.join(path.dirname(DIR), '..', '_tmp', `verify-all-${stamp}.md`);
    fs.writeFileSync(outPath, md);
    console.log(`\n汇总已写入 ${outPath}`);
    console.log(`PASS=${results.length - bad.length}  FAIL/其他=${bad.length}`);
    if (bad.length) process.exitCode = 1;
})();
