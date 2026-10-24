// 夹具（合成测试模型）生成的统一入口
//
// 为什么要有这一层（2026-10-15 整理）：
//   以前每个套件都在模块顶层直接 `execFileSync(process.execPath, [genScript, out])` 现造夹具。
//   两个问题：
//     1. **每次都造**：即使 `dist/` 里已经有同一份夹具也要重跑，慢且没必要；
//     2. **派生会失败**：在受限 shell / 部分 CI 下 `execFileSync(process.execPath, …)`
//        （派生自身 exe）会抛 **EBUSY (errno -4082)**，套件直接崩，看起来像"功能挂了"，
//        实际是环境问题。
//
// 约定：
//   · 目标文件**已存在** ⇒ 直接复用，不派生任何子进程，返回调用方给的 `summary` 常量；
//   · 不存在 ⇒ 派生生成器；派生也失败但文件已落地 ⇒ 同样复用 + 返回 summary；
//   · 都没有 ⇒ 抛出（真失败）。
//   ⇒ 想强制重造夹具：删掉 dist 下对应的 .ply，或设 `SPLATROOM_FIXTURE_REGEN=1`。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function ensureFixture({ gen, out, summary, genArgs = [], log }) {
    const say = log || (() => {});
    const force = process.env.SPLATROOM_FIXTURE_REGEN === '1';
    if (!force && fs.existsSync(out)) {
        say(`[fixture] 复用已有夹具 ${path.basename(out)}（跳过生成）`);
        return summary;
    }
    try {
        const o = execFileSync(process.execPath, [gen, out, ...genArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
        say(`[fixture] 已生成 ${path.basename(out)}`);
        try { return JSON.parse(String(o).trim().split('\n').pop()); } catch (e) { return summary; }
    } catch (e) {
        if (fs.existsSync(out)) {
            say(`[fixture] 生成器派生失败（${e.code}），但夹具已存在 ⇒ 复用`);
            return summary;
        }
        throw e;
    }
}

module.exports = { ensureFixture };
