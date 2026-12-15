/**
 * 高斯 2D 投影椭圆 —— **逐字复刻引擎光栅化顶点（gsplatCorner.js initCornerCov）的协方差**。
 * 渲染画多大，判定就多大 —— 这是拾取判定唯一的几何真相源。
 *
 * 为什么必须重写（两代教训）：
 *   ① 旧实现"3 主轴端点精确投影"：对深度方向延伸的大高斯，端点视深变化大、透视非线性，
 *      端点投影飞出几百像素 ⇒ CPU 椭圆远大于渲染环（用户录屏 2026-10-25"框选天空黑区，
 *      选中完全不相交的大雾高斯"：框在渲染环外 70px 仍命中）。
 *   ② 引擎有**两套**投影公式：compute 版（computeSplatCov，tt0 = J1·w0 + J2x·w2，含深度导数
 *      J2 项）只用于 tile 分配/culling；**真正决定画多大的是 raster 版 initCornerCov**：
 *      T = mvᵀ·J，cov = Tᵀ·Vrk·T 取屏幕 2×2 ⇒ cov2D = J1²·(M·w0, M·w1) 的 Gram 矩阵，
 *      **J2 项不进屏幕椭圆**（它只落在 cov[2][*]，屏幕只取 [0][0]/[0][1]/[1][1]）。
 *      判定必须用 raster 版，否则深度延伸的高斯照样虚大。
 *
 * 同源清单（与引擎逐项对齐）：
 *   · focal = viewportW × proj[0]（projMat00，引擎口径）
 *   · vz = min(view.z, -0.001)；view.z > 0 → invalid
 *   · w0/w1 = view 3×3 的**第 0/1 行**（WGSL viewMatrix[i].x 是列主序 data 的行向量）
 *   · M = diag(σ)·R（computeCovariance 的 transpose 推导 ⇒ M[i][j] = σ_i·R[i][j]）
 *   · raster：cov00 = J1²|M·w0|²、cov01 = J1²(M·w0)·(M·w1)、cov11 = J1²|M·w1|²，再 +0.3 padding
 *   · minContribution 剔除：引擎 compute 版（含 J2）`opacity × 2π × √det < 3`（gsplat-params
 *     默认 3）⇒ 该高斯进不了 tile ⇒ 渲染根本不画 ⇒ 拾取也不认
 *   · CPU 屏幕坐标 y 向下（渲染 NDC y 向上）⇒ 叉积项 b 变号
 *   · 特征分解 λ2 钳 0.1；引擎顶点里的 quad 半轴是 2×min(√(2λ), vmin)（vmin = min(1024, min(W,H))），
 *     但那是换算到 clip 前的量：projection 的 NDC 到像素还要乘 1/2（viewport_size 的倒数只到 NDC，
 *     clip→NDC 再 ×0.5 才到像素）。所以**屏幕上真正看见的环半径**是 min(√(2λ), vmin)。
 *     ⚠️ 曾经漏掉这个 1/2：CPU 判定椭圆、点选和轮廓采样都比渲染环大一倍 ——
 *     这正是用户长期反馈的“光标点击/框选的区域和实际被选中的高斯球不一致”的根因。
 */

/** 引擎 gsplat-params.js 的 minContribution 默认值（渲染不画 ⇒ 拾取不认）。 */
export const GSPLAT_MIN_CONTRIBUTION = 3;

export interface SplatEllipse2D {
    ok: boolean;
    /** 长半轴方向（单位向量，y 向下系）；短半轴方向 = (dirY, -dirX) */
    dirX: number;
    dirY: number;
    /** 半轴（像素，已钳 vmin） */
    rA: number;
    rB: number;
}

/**
 * @param viewData - view 矩阵（PlayCanvas Mat4.data，列主序 16）
 * @param proj00 - projectionMatrix.data[0]（projMat00）
 * @param opacity01 - sigmoid 后的 opacity（0-1）；null 时按 1 处理（无 opacity 列的异常数据）
 */
export const computeSplatEllipse2D = (
    viewData: ArrayLike<number>,
    proj00: number,
    viewportW: number,
    viewportH: number,
    qw: number,
    qx: number,
    qy: number,
    qz: number,
    s0: number,
    s1: number,
    s2: number,
    wx: number,
    wy: number,
    wz: number,
    opacity01: number | null
): SplatEllipse2D => {
    const fail: SplatEllipse2D = { ok: false, dirX: 1, dirY: 0, rA: 0, rB: 0 };

    // 视空间中心（view × world；Mat4.data 列主序：data[col*4+row]）
    const vx = viewData[0] * wx + viewData[4] * wy + viewData[8] * wz + viewData[12];
    const vy = viewData[1] * wx + viewData[5] * wy + viewData[9] * wz + viewData[13];
    const vz = viewData[2] * wx + viewData[6] * wy + viewData[10] * wz + viewData[14];
    if (vz > 0) {
        return fail;   // 引擎：viewCenter.z > 0（在相机后）→ invalid
    }
    const vzc = Math.min(vz, -0.001);
    const focal = viewportW * proj00;   // 引擎口径：viewport_size.x × projMat00
    const J1 = focal / vzc;
    const J2x = -J1 / vzc * vx;
    const J2y = -J1 / vzc * vy;

    // w0/w1/w2 = view 3×3 的行（视空间 x/y/z 轴在世界系的表示）
    const w0x = viewData[0], w0y = viewData[4], w0z = viewData[8];
    const w1x = viewData[1], w1y = viewData[5], w1z = viewData[9];
    const w2x = viewData[2], w2y = viewData[6], w2z = viewData[10];

    // 四元数 → 旋转（与编辑器既有实现同式，probe-ring-geom 实测与渲染对齐）
    const qn = Math.hypot(qw, qx, qy, qz) || 1;
    const nw = qw / qn, nx = qx / qn, ny = qy / qn, nz = qz / qn;
    const rot = (rx: number, ry: number, rz: number, out: number[]) => {
        const tx = 2 * (ny * rz - nz * ry);
        const ty = 2 * (nz * rx - nx * rz);
        const tz = 2 * (nx * ry - ny * rx);
        out[0] = rx + nw * tx + (ny * tz - nz * ty);
        out[1] = ry + nw * ty + (nz * tx - nx * tz);
        out[2] = rz + nw * tz + (nx * ty - ny * tx);
    };
    const sg0 = Math.exp(s0), sg1 = Math.exp(s1), sg2 = Math.exp(s2);
    const t0 = [0, 0, 0];
    const t1 = [0, 0, 0];
    const t2 = [0, 0, 0];
    rot(w0x, w0y, w0z, t0);
    rot(w1x, w1y, w1z, t1);
    rot(w2x, w2y, w2z, t2);
    // p_i = M·w_i = σ ⊙ (R·w_i)（M = diag(σ)·R）
    const p0x = sg0 * t0[0], p0y = sg1 * t0[1], p0z = sg2 * t0[2];
    const p1x = sg0 * t1[0], p1y = sg1 * t1[1], p1z = sg2 * t1[2];

    // ===== raster 几何（initCornerCov）：屏幕协方差 = J1²·(p0,p1) 的 Gram 矩阵 =====
    const J12 = J1 * J1;
    const aUp = J12 * (p0x * p0x + p0y * p0y + p0z * p0z) + 0.3;
    const bUp = J12 * (p0x * p1x + p0y * p1y + p0z * p1z);
    const cUp = J12 * (p1x * p1x + p1y * p1y + p1z * p1z) + 0.3;

    // ===== minContribution 剔除（compute 版 det，含 J2 —— 引擎用它决定画不画）=====
    {
        const b0cx = sg0 * (J1 * t0[0] + J2x * t2[0]);
        const b0cy = sg1 * (J1 * t0[1] + J2x * t2[1]);
        const b0cz = sg2 * (J1 * t0[2] + J2x * t2[2]);
        const b1cx = sg0 * (J1 * t1[0] + J2y * t2[0]);
        const b1cy = sg1 * (J1 * t1[1] + J2y * t2[1]);
        const b1cz = sg2 * (J1 * t1[2] + J2y * t2[2]);
        const aC = b0cx * b0cx + b0cy * b0cy + b0cz * b0cz + 0.3;
        const bC = b0cx * b1cx + b0cy * b1cy + b0cz * b1cz;
        const cC = b1cx * b1cx + b1cy * b1cy + b1cz * b1cz + 0.3;
        const detC = aC * cC - bC * bC;
        if (detC <= 0) {
            return fail;
        }
        const opa = opacity01 ?? 1;
        if (opa * 6.283185 * Math.sqrt(detC) < GSPLAT_MIN_CONTRIBUTION) {
            return fail;
        }
    }

    // y 翻转（渲染 NDC y 向上 → CPU 屏幕 y 向下）：叉积项变号，a/c 不变
    const a = aUp;
    const b = -bUp;
    const c = cUp;

    // 特征分解（同引擎 initCornerCov），λ2 钳 0.1
    const mid = 0.5 * (a + c);
    const rad = Math.hypot(0.5 * (a - c), b);
    const l1 = mid + rad;
    const l2 = Math.max(mid - rad, 0.1);
    const vmin = Math.min(1024, Math.min(viewportW, viewportH));
    // Screen-space support boundary: the engine's cached/vertex axis is
    // 2 * min(sqrt(2λ), vmin) before the NDC→pixel 0.5 conversion. The visible
    // ring (and the id pass) therefore has half-axis min(sqrt(2λ), vmin).
    const rA = Math.min(Math.sqrt(2 * l1), vmin);
    const rB = Math.min(Math.sqrt(2 * l2), vmin);

    // 主轴方向（y 向下系；引擎 diagonalVector 公式在翻转系下 b 已变号，形式不变）
    let dx = b, dy = l1 - a;
    const dn = Math.hypot(dx, dy);
    if (dn < 1e-12) {
        dx = 1; dy = 0;
    } else {
        dx /= dn; dy /= dn;
    }
    return { ok: true, dirX: dx, dirY: dy, rA, rB };
};
