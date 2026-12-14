/**
 * 拾取的**深度口径**：高斯沿视线方向的前表面深度（"眼睛看到的最前面"）。
 *
 * 为什么不能用中心深度（用户 2026-10-26 明确要求）：
 *   "只选取最靠近摄像机的高斯，被遮挡的高斯球不被选中"。
 *   眼睛看到的是**该像素处最前面的表面**，不是高斯中心。对沿视线方向延伸的大高斯
 *   （雾、斜向地面、细长毛丝），中心深度与前表面深度能差很远 —— 用中心深度排序就会出现
 *   "点上面选中下面"。所以拾取必须按**前表面**排序，而不是按中心。
 *
 * 做法：射线 o + t·d 与该高斯的 **2√2σ 椭球面**（马氏距离 = 2√2）求最近交点，
 *   交点沿视线的视深度 w = w_center − t·(d_z_view) 就是它的前表面深度。
 *   视深度 w = −z_view（越大越远），与引擎 pick pass 的 clip.w 同口径。
 *   形状取 2√2σ 是为了与**命中椭圆同源**（渲染环 = 2√2σ 投影椭圆），命中与深度用同一形状。
 *
 * ⚠️ 命中判定仍然必须用 **2D 投影椭圆**（splat-ellipse2d.ts）：3D 椭球求交与眼睛看到的
 *   2D 投影椭圆在透视下并不等价（深度方向扁的高斯尤其如此）。本模块只负责**深度**，
 *   不负责命中 —— 命中归 ellipsePickAll / selectVisibleCover。
 */

/** 3×3 矩阵求逆（行主序 9 个数）。成功返回 true。 */
export const invert3x3 = (m: ArrayLike<number>, out: Float64Array): boolean => {
    const a = m[0], b = m[1], c = m[2];
    const d = m[3], e = m[4], f = m[5];
    const g = m[6], h = m[7], i = m[8];
    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (!isFinite(det) || Math.abs(det) < 1e-12) {
        return false;
    }
    const inv = 1 / det;
    out[0] = A * inv;
    out[1] = -(b * i - c * h) * inv;
    out[2] = (b * f - c * e) * inv;
    out[3] = B * inv;
    out[4] = (a * i - c * g) * inv;
    out[5] = -(a * f - c * d) * inv;
    out[6] = C * inv;
    out[7] = -(a * h - b * g) * inv;
    out[8] = (a * e - b * d) * inv;
    return true;
};

/**
 * 屏幕像素 → 世界单位视线方向。
 *
 * 与引擎的投影口径一致：focal = viewportW × proj00（引擎 gsplatCorner 的写法），
 * 相机右/上向量取 view 矩阵的第 0/1 行（列主序 data ⇒ view[0],view[4],view[8] 是第 0 行）。
 *
 * @param view - view 矩阵（列主序 16）
 * @param proj00 - projectionMatrix.data[0]
 * @param px, - py - 设备像素（y 向下）
 * @param out - [x,y,z] 单位方向（世界，相机 → 场景）
 */
export const pixelRayDirection = (
    view: ArrayLike<number>,
    proj00: number,
    width: number,
    height: number,
    px: number,
    py: number,
    out: Float64Array
): void => {
    // 相机基（世界）：forward = -view 第 2 行，right = view 第 0 行，up = view 第 1 行
    const rx = view[0], ry = view[4], rz = view[8];
    const ux = view[1], uy = view[5], uz = view[9];
    const fx = -view[2], fy = -view[6], fz = -view[10];
    const focal = width * proj00;
    const sx = (px - width * 0.5) / focal;
    const sy = (height * 0.5 - py) / focal;
    const dx = fx + rx * sx + ux * sy;
    const dy = fy + ry * sx + uy * sy;
    const dz = fz + rz * sx + uz * sy;
    const len = Math.hypot(dx, dy, dz) || 1;
    out[0] = dx / len;
    out[1] = dy / len;
    out[2] = dz / len;
};

/**
 * 射线与高斯 2σ 椭球面的最近交点距离（沿射线，单位与世界坐标一致）。
 *
 * @param dx,dy,dz - 单位视线方向（世界）
 * @param ux,uy,uz - 相机位置 − 高斯中心（世界）
 * @param wInv - 实体世界变换 3×3 的逆（行主序 9）；把世界向量变回模型局部
 * @param qw,qx,qy,qz - 高斯旋转四元数（**w,x,y,z** 顺序，与引擎 rot_0..3 一致）
 * @param invS0,invS1,invS2 - 1/σ（σ = exp(logScale)）
 * @returns t ≥ 0；无交（射线不穿过 2σ 椭球）返回 -1
 */
export const splatFrontDistance = (
    dx: number, dy: number, dz: number,
    ux: number, uy: number, uz: number,
    wInv: Float64Array,
    qw: number, qx: number, qy: number, qz: number,
    invS0: number, invS1: number, invS2: number
): number => {
    // 1) 世界 → 模型局部（实体逆变换）
    const dux = wInv[0] * dx + wInv[1] * dy + wInv[2] * dz;
    const duy = wInv[3] * dx + wInv[4] * dy + wInv[5] * dz;
    const duz = wInv[6] * dx + wInv[7] * dy + wInv[8] * dz;
    const uux = wInv[0] * ux + wInv[1] * uy + wInv[2] * uz;
    const uuy = wInv[3] * ux + wInv[4] * uy + wInv[5] * uz;
    const uuz = wInv[6] * ux + wInv[7] * uy + wInv[8] * uz;

    // 2) 去旋转（Rᵀ·v；R 的行由四元数 w,x,y,z 给出）
    const qn = Math.hypot(qw, qx, qy, qz) || 1;
    const nw = qw / qn, nx = qx / qn, ny = qy / qn, nz = qz / qn;
    const r00 = 1 - 2 * (ny * ny + nz * nz);
    const r01 = 2 * (nx * ny - nw * nz);
    const r02 = 2 * (nx * nz + nw * ny);
    const r10 = 2 * (nx * ny + nw * nz);
    const r11 = 1 - 2 * (nx * nx + nz * nz);
    const r12 = 2 * (ny * nz - nw * nx);
    const r20 = 2 * (nx * nz - nw * ny);
    const r21 = 2 * (ny * nz + nw * nx);
    const r22 = 1 - 2 * (nx * nx + ny * ny);
    const dlx = r00 * dux + r10 * duy + r20 * duz;
    const dly = r01 * dux + r11 * duy + r21 * duz;
    const dlz = r02 * dux + r12 * duy + r22 * duz;
    const ulx = r00 * uux + r10 * uuy + r20 * uuz;
    const uly = r01 * uux + r11 * uuy + r21 * uuz;
    const ulz = r02 * uux + r12 * uuy + r22 * uuz;

    // 3) 除以各轴 σ ⇒ 无量纲空间（马氏距离 = 1 即 1σ 面，= 2 即 2σ 面）
    const Dx = dlx * invS0, Dy = dly * invS1, Dz = dlz * invS2;
    const Ux = ulx * invS0, Uy = uly * invS1, Uz = ulz * invS2;

    // 4) 解 |U + t·D|² = K（K = 8 ⇒ 马氏距离 2√2 ⇒ **与命中椭圆同一个形状**：
    //    渲染环 = 2√2σ 投影椭圆，深度也用 2√2σ 椭球的前表面 ⇒ 命中与深度同源）
    const A = Dx * Dx + Dy * Dy + Dz * Dz;
    if (!(A > 1e-20)) {
        return -1;
    }
    const B = 2 * (Dx * Ux + Dy * Uy + Dz * Uz);
    const C = Ux * Ux + Uy * Uy + Uz * Uz - 8;
    const disc = B * B - 4 * A * C;
    if (disc < 0) {
        return -1;
    }
    const sq = Math.sqrt(disc);
    const t1 = (-B - sq) / (2 * A);
    const t2 = (-B + sq) / (2 * A);
    let t = t1;
    if (t < 0) {
        t = t2;
    }
    if (t < 0) {
        return -1;
    }
    return t;
};

/**
 * 视深度（clip.w 口径，越大越远）沿视线随距离 t 的变化率：w(t) = w0 + t·k。
 * k = −d_z_view（d 的视空间 z 分量取负）。相机朝 −z ⇒ d_z_view < 0 ⇒ k > 0。
 */
export const viewDepthRate = (view: ArrayLike<number>, dx: number, dy: number, dz: number): number => {
    const dzView = view[2] * dx + view[6] * dy + view[10] * dz;
    return -dzView;
};
