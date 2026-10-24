/**
 * CPU 版的"每像素最前表面是哪个高斯"—— unified（引擎 GPU 排序）通路的拾取实现。
 *
 * 为什么要有这一份（**量出来的结论，不是偏好**，证据见 `docs/进度存档.md` 探针 54~64）：
 *   · 这条通路上引擎的拾取那一遍用的是**它自己的拾取材质**（绘制瞬间读到的材质
 *     `matIsOurs = false`），我们的片元不参与 ⇒ 我们怎么写 id 都没用；
 *   · 它写的是 `vPickId`，来自 work buffer 的 `pcId` 流，而**资源格式里根本没有这条流**
 *     （`GSplatResource` 的流列表是写死的：splatColor / transformA / transformB / splatSH_*），
 *     引擎自带的 id 又是 `placementId`（按元素、不是按高斯）⇒ `vPickId` 恒为 0。
 *   所以那条路给不出"这个像素上是哪个高斯"；主线仍然用它（那条路是好的、而且快）。
 *
 * 这一份是纯计算（不 import playcanvas、不碰 DOM），所以将来可以直接搬进 selection-worker。
 * 语义与 GPU 那条**对齐**：
 *   · 每像素只留**最前面**的高斯（按 clip.w，即视空间深度）；
 *   · 背景像素回 `0xFFFFFFFF`（与 `Picker.readIds` 的解码一致：`>>> 0`）；
 *   · "已删除且不显示"的高斯不参与（与 pick pass 的语义一致）。
 *
 * 已知简化（写清楚，免得被当成 bug）：**用高斯中心点**判定覆盖，不铺开它的投影椭圆。
 * 对 ring 模式（"只选表面"要的是"这一片像素上最前的那些高斯"这个**集合**）足够；
 * 对超大高斯（中心在框外、却盖住框内）会少算——要更准就得铺椭圆，代价是 O(覆盖像素数)。
 *
 * ⚠️ 2026-10-22：上面这条"会少算"已经**变成用户报障**了（环模式框选，几个大球明明盖住框内，
 * 却一个都选不中——因为它们中心在框外）。解法不是铺椭圆（O(覆盖像素数)，20M 上不可行），
 * 而是 `footprint` 模式：额外做一次**圆-矩形相交**判定（圆的半径 = 该高斯的 2σ 最大轴屏半径，
 * 与渲染的 2σ 截断、环带同源），把"投影盖住框"的高斯也收进 `coverIds`。
 * 这个判定是**每高斯 O(1)**（不写像素），所以代价仍是一趟 O(n) —— 与原来的拾取同阶。
 */

export type CpuPickParams = {
    numSplats: number;
    x: Float32Array;
    y: Float32Array;
    z: Float32Array;
    /** 每高斯的 opacity 列（原始 logit；`activated` 为真时它已经是 0..1）—— 深度 pass 要用 */
    opacity?: Float32Array;
    /** 数据是否已经"激活"（= opacity 已经是 alpha 而不是 logit） */
    activated?: boolean;
    /** 深度归一化用的裁剪面（与 `uSplatCameraParams` 一致：(linear - near) / (far - near)） */
    near?: number;
    far?: number;
    /** 每高斯的 state 字节（bit0 选中 / bit1 锁定 / bit2 删除）；没有就传 null */
    state: Uint8Array | null;
    /** "删除但显示"时，已删除的高斯仍然参与拾取（与 pick pass 的 showDeleted 一致） */
    showDeleted: boolean;
    /** 列主序 4x4：投影矩阵 */
    projection: ArrayLike<number>;
    /** 列主序 4x4：视图矩阵 */
    view: ArrayLike<number>;
    /** 列主序 4x4：该 splat 元素的 world transform */
    worldTransform: ArrayLike<number>;
    /** 目标像素尺寸（device 像素，= scene.targetSize） */
    width: number;
    height: number;
    /** 要拾取的像素矩形（左上角 + 宽高，y 向下，与 GPU 那条路的归一化坐标一致） */
    px0: number;
    py0: number;
    pw: number;
    ph: number;
    /**
     * true = 额外收集"**投影椭圆与矩形相交**"的高斯（环模式框选）。
     * 需要同时给 `maxRadius`；不给就退化成原来的"只看中心点"。
     */
    footprint?: boolean;
    /**
     * 每高斯的 **2σ 最大轴世界半径**（= 2 × exp(max(scale))），footprint 模式必填。
     * 调用方按 scale 列对象身份缓存，避免每次重算（见 editor.ts 的 getMaxScales）。
     */
    maxRadius?: Float32Array | null;
};

export type CpuPickResult = {
    /** 行主序的 id（0xFFFFFFFF = 背景） */
    ids: Uint32Array;
    /** 每像素最前表面的深度（clip.w）—— 诊断用 */
    depth: Float32Array;
    /**
     * 每像素的**归一化前表面深度**（0..1，用 `(linear - near) / (far - near)` 归一；
     * 该像素没有任何高斯时是 NaN）。语义与 GPU 深度 pass 的 `decodeDepth` 对齐：
     * R = Σ depth·α、A = 透射率，解码结果 = R / (1 - A)。
     */
    normalizedDepth: Float32Array;
    /** 参与测试的高斯数（诊断） */
    tested: number;
    /** footprint 模式下"投影盖住矩形、但中心不在矩形内"的高斯 id（去重前，升序） */
    coverIds: Uint32Array;
};

export const cpuPickRect = (params: CpuPickParams): CpuPickResult => {
    const {
        numSplats, x, y, z, state, showDeleted,
        projection: p, view: v, worldTransform: m,
        width, height, px0, py0, pw, ph
    } = params;

    const count = pw * ph;
    const ids = new Uint32Array(count).fill(0xFFFFFFFF);
    const depth = new Float32Array(count).fill(Infinity);

    // 深度通道：与 GPU 那条同样的记账方式（R = Σ depth·α、A = Π(1-α)），
    // 遍历顺序不是"由前到后"，但 α 很小时 α 加权平均对顺序不敏感（本文件头已说明是近似）。
    const opacity = params.opacity;
    const activated = params.activated === true;
    const near = Number.isFinite(params.near) ? (params.near as number) : 0;
    const far = Number.isFinite(params.far) ? (params.far as number) : 1;
    const invDepthSpan = 1 / Math.max(far - near, 1e-6);
    const depthSum = opacity ? new Float32Array(count) : null;
    const trans = opacity ? new Float32Array(count).fill(1) : null;

    const x0 = px0;
    const y0 = py0;
    const x1 = px0 + pw;
    const y1 = py0 + ph;

    // footprint 模式（环模式框选）：额外收"投影盖住框、中心在框外"的高斯
    const footprint = params.footprint === true && !!params.maxRadius;
    const maxRadius = params.maxRadius;
    const focalPx = 0.5 * height * p[5];
    // 候选记账：id / 深度 / 屏幕中心与半径（第二阶段的粗 z-buffer 用）
    const candId: number[] = [];
    const candDepth: number[] = [];
    const candGeo: number[] = [];   // 每候选 3 个数：sx, sy, rPx

    let tested = 0;

    for (let i = 0; i < numSplats; i++) {
        if (state && (state[i] & 4) !== 0 && !showDeleted) {
            continue;
        }

        // local -> world（列主序：m[col*4 + row]）
        const lx = x[i];
        const ly = y[i];
        const lz = z[i];
        const wx = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
        const wy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
        const wz = m[2] * lx + m[6] * ly + m[10] * lz + m[14];

        // world -> view -> clip
        const vx = v[0] * wx + v[4] * wy + v[8] * wz + v[12];
        const vy = v[1] * wx + v[5] * wy + v[9] * wz + v[13];
        const vz = v[2] * wx + v[6] * wy + v[10] * wz + v[14];

        const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15];
        if (!(cw > 1e-6)) {
            continue;   // 在相机后面 / 退化
        }
        tested++;

        const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12];
        const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13];
        const ndcX = cx / cw;
        const ndcY = cy / cw;

        // NDC -> 像素：x 向右、y 向下（WebGPU 渲染目标行 0 = 顶部，与 picker 的读回映射一致）
        const sx = (ndcX * 0.5 + 0.5) * width;
        const sy = (0.5 - ndcY * 0.5) * height;

        // ① footprint 档（环模式框选）：**圆-矩形相交**判"这个高斯的投影盖住了框"。
        //    注意放在"中心必须在画面内"之前 —— 中心在框外、甚至在画面外的大高斯，只要投影
        //    半径够大就应当算命中（用户报障的正是这种：几个大球盖住框，中心却在框外）。
        //    半径口径 = 2σ 最大轴（与渲染的 2σ 截断、环模式的环带同源）。
        if (footprint && maxRadius) {
            const rPx = maxRadius[i] * focalPx / cw;
            // 半径可以是亚微米级（超小/超远的高斯）：仍然要当候选 —— 只要中心在框内，
            // 它就是"框住的东西"，交给下面的可见性判定（此时覆盖半径约等于 0，只占自己那一格）。
            if (rPx >= 0 && Number.isFinite(rPx)) {
                const ddx = sx < x0 ? x0 - sx : (sx > x1 ? sx - x1 : 0);
                const ddy = sy < y0 ? y0 - sy : (sy > y1 ? sy - y1 : 0);
                if (ddx * ddx + ddy * ddy <= rPx * rPx) {
                    candId.push(i);
                    candDepth.push(cw);
                    candGeo.push(sx, sy, rPx);
                }
            }
        }

        // 中心必须在画面内 —— 这一条只管下面"写像素"的那部分
        if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) {
            continue;
        }

        const ix = Math.floor(sx);
        const iy = Math.floor(sy);

        // 该高斯的 alpha（深度通道用）：未激活的数据是 logit，要做一次 sigmoid
        let alpha = 0;
        if (depthSum) {
            const o = opacity![i];
            alpha = activated ? o : 1 / (1 + Math.exp(-o));
            if (!(alpha > 1e-6)) {
                alpha = 0;
            }
        }
        // 归一化前表面深度（与 per-instance 的 PICK_PASS 同式：(linear - near) / (far - near)）
        const nd = (cw - near) * invDepthSpan;

        // 覆盖：中心 + 一圈（3×3）。为什么要这一圈 —— 只写中心像素的话，实测"点画面正中"
        // 经常落在两个中心之间 ⇒ 返回背景（`readId` 就直接失效了），而且 ring 模式选到的集合
        // 比 GPU 那条明显偏小（21539 个像素里只有 125 个有中心）。
        // 3×3 是**成本上界**：每个高斯最多 9 次比较，2000 万点约 1.8 亿次（可接受）。
        for (let dy = -1; dy <= 1; dy++) {
            const py = iy + dy;
            if (py < y0 || py >= y1) {
                continue;
            }
            for (let dx = -1; dx <= 1; dx++) {
                const px = ix + dx;
                if (px < x0 || px >= x1) {
                    continue;
                }
                const k = (py - y0) * pw + (px - x0);
                if (cw < depth[k]) {
                    depth[k] = cw;
                    ids[k] = i;
                }
                if (depthSum && trans) {
                    depthSum[k] += nd * alpha * trans[k];
                    trans[k] *= 1 - alpha;
                }
            }
        }
    }

    const normalizedDepth = new Float32Array(count).fill(NaN);
    if (depthSum && trans) {
        for (let k = 0; k < count; k++) {
            const visible = 1 - trans[k];
            normalizedDepth[k] = visible > 1e-6 ? depthSum[k] / visible : NaN;
        }
    }

    // ===== 阶段二（footprint）：粗粒度 z-buffer 判"这个高斯在框里**看得见**吗" =====
    //
    // 为什么不能直接全收：那等于"穿透选择" —— 被前墙挡住的整面后墙也会被选中，
    // 违反用户的第 1 条规则（近处先选中）。而逐像素 z-buffer 是 O(覆盖像素数)，不可行，
    // 所以用 ≤48×48 的格子：先按**圆盘**覆盖把每个候选的深度铺进格子取 min，再保留
    // "在某一格里就是最近那个"的候选。格子上限 48 而不是 32：实测 32（CELL=4px）时
    // 120×100 的框里 110 个前表面真值会漏 2 个（格子内被旁边更近的高斯压掉），48 就干净了。
    //
    // ⚠️ 必须用**圆盘**、不能用包围盒：巨高斯的包围盒是整个框，逐格都会被"别处更近的东西"
    // 压掉 —— 实测那样会把 494 个覆盖候选只剩 19 个（用户要的大球全丢）。按圆盘判，
    // 大球自己所在的那片格子就是它最近，于是被正确保留。
    const cover: number[] = [];
    if (footprint && candId.length) {
        const CELL = Math.max(2, Math.ceil(Math.max(pw, ph) / 48));
        const gw = Math.max(1, Math.ceil(pw / CELL));
        const gh = Math.max(1, Math.ceil(ph / CELL));
        const cellMin = new Float32Array(gw * gh).fill(Infinity);
        const halfDiag = CELL * 0.7072;   // 格子中心判定的宽容（半对角）
        const n2 = candId.length;
        const gx0 = new Int32Array(n2);
        const gx1 = new Int32Array(n2);
        const gy0 = new Int32Array(n2);
        const gy1 = new Int32Array(n2);
        const clampX = (v: number) => Math.max(0, Math.min(gw - 1, Math.floor((v - x0) / CELL)));
        const clampY = (v: number) => Math.max(0, Math.min(gh - 1, Math.floor((v - y0) / CELL)));
        for (let c = 0; c < n2; c++) {
            const sx = candGeo[c * 3], sy = candGeo[c * 3 + 1], r = candGeo[c * 3 + 2];
            gx0[c] = clampX(sx - r);
            gx1[c] = clampX(sx + r);
            gy0[c] = clampY(sy - r);
            gy1[c] = clampY(sy + r);
        }
        // 铺：每个候选把自己圆心附近的格子按深度取 min
        for (let c = 0; c < n2; c++) {
            const sx = candGeo[c * 3], sy = candGeo[c * 3 + 1], r = candGeo[c * 3 + 2];
            const d = candDepth[c];
            const rr = (r + halfDiag) * (r + halfDiag);
            for (let gy = gy0[c]; gy <= gy1[c]; gy++) {
                const cy = y0 + (gy + 0.5) * CELL - sy;
                const row = gy * gw;
                for (let gx = gx0[c]; gx <= gx1[c]; gx++) {
                    const cx = x0 + (gx + 0.5) * CELL - sx;
                    if (cx * cx + cy * cy > rr) {
                        continue;
                    }
                    const k = row + gx;
                    if (d < cellMin[k]) {
                        cellMin[k] = d;
                    }
                }
            }
        }
        // 选：在它覆盖的任一格里，它就是最近的那个（1e-3 相对容差，同表面上相邻高斯差远小于它）
        for (let c = 0; c < n2; c++) {
            const sx = candGeo[c * 3], sy = candGeo[c * 3 + 1], r = candGeo[c * 3 + 2];
            const d = candDepth[c];
            const rr = (r + halfDiag) * (r + halfDiag);
            let visible = false;
            for (let gy = gy0[c]; gy <= gy1[c] && !visible; gy++) {
                const cy = y0 + (gy + 0.5) * CELL - sy;
                const row = gy * gw;
                for (let gx = gx0[c]; gx <= gx1[c]; gx++) {
                    const cx = x0 + (gx + 0.5) * CELL - sx;
                    if (cx * cx + cy * cy > rr) {
                        continue;
                    }
                    if (d <= cellMin[row + gx] * 1.02) {
                        visible = true;
                        break;
                    }
                }
            }
            if (visible) {
                cover.push(candId[c]);
            }
        }
    }

    return { ids, depth, normalizedDepth, tested, coverIds: Uint32Array.from(cover) };
};

/**
 * 单点拾取（`readId` 的语义）：取"**中心离该点足够近、且最靠前**"的那个高斯。
 *
 * 为什么单独一条：GPU 那条路是把高斯的**投影椭圆**栅格化，所以画面正中的像素几乎总被某个
 * 高斯盖住；CPU 版若只按中心点写像素，实测"点画面正中"经常落在两个中心之间 ⇒ 直接返回背景。
 * 要完全对齐就得栅格化椭圆，而那是 O(覆盖像素数)：2000 万点 × 每个约 300 像素 = 几十亿次写入，
 * 不可行（见本文件头的"已知简化"）。所以单点拾取改成"半径内最近的候选里取最前的"：
 * 代价仍是 O(高斯数) 一趟扫描，语义上对"点一下就选中那个高斯"够用。
 *
 * @param params - 投影所需的数据与目标尺寸，外加 px/py/radius
 * @returns 命中的高斯 id（没有候选时 -1）与它的归一化前表面深度（没有候选时 NaN）
 */
export const cpuPickNearest = (
    params: Omit<CpuPickParams, 'px0' | 'py0' | 'pw' | 'ph'> & { px: number, py: number, radius?: number }
): { id: number, depth: number } => {
    const {
        numSplats, x, y, z, state, showDeleted,
        projection: p, view: v, worldTransform: m, width, height
    } = params;
    const px = params.px;
    const py = params.py;
    const r = Math.max(0, params.radius ?? 6);
    const r2 = r * r;
    const near = Number.isFinite(params.near) ? (params.near as number) : 0;
    const far = Number.isFinite(params.far) ? (params.far as number) : 1;
    const invDepthSpan = 1 / Math.max(far - near, 1e-6);

    let bestId = -1;
    let bestDist2 = Infinity;
    let bestDepth = Infinity;

    for (let i = 0; i < numSplats; i++) {
        if (state && (state[i] & 4) !== 0 && !showDeleted) {
            continue;
        }
        const lx = x[i];
        const ly = y[i];
        const lz = z[i];
        const wx = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
        const wy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
        const wz = m[2] * lx + m[6] * ly + m[10] * lz + m[14];

        const vx = v[0] * wx + v[4] * wy + v[8] * wz + v[12];
        const vy = v[1] * wx + v[5] * wy + v[9] * wz + v[13];
        const vz = v[2] * wx + v[6] * wy + v[10] * wz + v[14];

        const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15];
        if (!(cw > 1e-6)) {
            continue;
        }
        const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12];
        const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13];
        const ndcX = cx / cw;
        const ndcY = cy / cw;
        if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) {
            continue;
        }
        const sx = (ndcX * 0.5 + 0.5) * width;
        const sy = (0.5 - ndcY * 0.5) * height;
        const ddx = sx - px;
        const ddy = sy - py;
        const dist2 = ddx * ddx + ddy * ddy;
        if (dist2 > r2) {
            continue;
        }
        // **先比"更靠前"，同深度再比"离点更近"**。
        // 顺序反过来的话（先近后前），深度 pass 会取到"中心最近的那个"，而它可能是背景上的高斯
        // —— 实测三个采样点因此给出 0.637/0.638/0.638，而主线（α 加权的**前表面**）是 0.439/0.388/0.381。
        // 拾取也一样：点在什么上面，就该选前面那个。
        if (cw < bestDepth - 1e-6 || (Math.abs(cw - bestDepth) <= 1e-6 && dist2 < bestDist2)) {
            bestId = i;
            bestDist2 = dist2;
            bestDepth = cw;
        }
    }

    return bestId >= 0 ?
        { id: bestId, depth: (bestDepth - near) * invDepthSpan } :
        { id: -1, depth: NaN };
};
