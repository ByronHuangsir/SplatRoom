/**
 * bend-tool.ts -- 环控制点形变（细柄弯曲）工具。
 *
 * 交互（MVP）：
 *   1. 在柄上点几下 → 控制点（2~12 个）；
 *   2. 「生成」→ Catmull-Rom 等弧长采样出 N 个环，同时算出影响范围并分配调色板槽；
 *   3. 点中某个环（圆环标记）→ gizmo 出现 → 拖动 → 实时弯曲（第 k 环绕第 k-1 环转，
 *      k 之前不动、k 之后跟着走）；第 0 环永远是锚点；
 *   4. 「提交」→ 入历史（可撤销）；
 *   5. 「读入路径」→ 半自动通道：JSON 里给 source/target 两条折线，直接把柄弯到目标位置。
 *
 * 为什么全程只用调色板、不动点数据：
 *   渲染（GLSL `applyPaletteTransform` / WGSL 孪生）、包围盒、直方图、CPU 拾取、范围选择、
 *   以及导出（`SplatChunkSource` → `SingleSplat` 会对位置/四元数/尺度/SH 都应用调色板矩阵）
 *   全都认"每高斯一个 3x4 仿射"，所以弯曲结果天然能渲染、能导出、能撤销（只存索引映射，
 *   不用复制几十 MB 的点数据）。
 *
 * 踩过的两个必然坑（本文件里都处理了）：
 *   - `updatePositions()` 只刷新 **State.selected** 那些行的中心/排序键 ⇒ 提交时必须把受影响行
 *     选上（MultiOp 里先 SelectOp 再 BendPaletteOp）；
 *   - gizmo 拖动走 `edit.add(op, suppressOp=true)`（不执行 do()），所以 op 的行号/索引必须在
 *     提交前算好传进去 —— 与 `splats-transform-handler.ts` 的 P0-5 是同一个坑。
 */
import { Button, Container, Label, NumericInput } from '@playcanvas/pcui';
import { Entity, Mat4, Quat, Ray, TranslateGizmo, Vec3, Vec4 } from 'playcanvas';

import { BendPaletteOp, MultiOp, SelectOp } from '../core/edit-ops';
import { Events } from '../core/events';
import { Scene } from '../scene/scene';
import { ToolOverlay, OverlayWriter } from '../scene/tool-overlay';
import { AXIAL_BINS, BendAffect, BendPath, RADIAL_BINS, identity, transformPoint } from '../splat/bend-core';
import { Splat } from '../splat/splat';
import { State } from '../splat/splat-state';
import { i18n } from '../ui/localization';

// 最多几个控制点（再多对细柄没意义，环数才是分辨率来源）
const MAX_CONTROL_POINTS = 12;

// 指针位移小于这个像素数仍算点击
const CLICK_TOLERANCE = 4;

// 点选已有环的屏幕容差（像素）
const RING_PICK_PX = 14;

// 拾取表面点时，中心投影落在光标多少像素内的候选
const PICK_RADIUS = 8;
const PICK_RADIUS_FAR = 24;

// 环标记的分段数（每环画一个圆）
const RING_SEGMENTS = 16;

// 一个调色板旧槽最多允许拆成几种（超过就要求用户先处理已有变换）
const MAX_OLD_SLOTS = 4;

// 每环槽数 = 轴向档 × 径向档
const SLOTS_PER_RING = AXIAL_BINS * RADIAL_BINS;

const mat = new Mat4();
const mat4 = new Mat4();
const vec4 = new Vec4();
const ray = new Ray();
const v = new Vec3();
const w = new Vec3();
const a = new Vec3();
const b = new Vec3();
const right = new Vec3();
const upv = new Vec3();

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : (x > hi ? hi : x));

// 2D 点到线段距离（屏幕空间点选用）
const segDist2d = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
    const abx = bx - ax;
    const aby = by - ay;
    const l2 = abx * abx + aby * aby;
    const t = l2 > 1e-12 ? clamp(((px - ax) * abx + (py - ay) * aby) / l2, 0, 1) : 0;
    return Math.hypot(ax + abx * t - px, ay + aby * t - py);
};

// Mat4（列主序 16）→ 调色板布局（行主序 3x4，12 float）
const mat4ToRows = (m: Mat4) => {
    const d = m.data;
    const out = new Float32Array(12);
    out[0] = d[0]; out[1] = d[4]; out[2] = d[8]; out[3] = d[12];
    out[4] = d[1]; out[5] = d[5]; out[6] = d[9]; out[7] = d[13];
    out[8] = d[2]; out[9] = d[6]; out[10] = d[10]; out[11] = d[14];
    return out;
};

// 环控制点形变的一次"会话"：路径 + 影响集 + 调色板分配
interface BendSession {
    splat: Splat;
    path: BendPath;
    affect: BendAffect;
    base: number;
    stride: number;
    count: number;
    oldMats: Float32Array[];
    rows: Uint32Array;
    prevIdx: Uint16Array;
    nextIdx: Uint16Array;
    matrices: Float32Array;
    ringMats: Float32Array[];
    dirty: boolean;
    committed: boolean;
    // 半自动通道（读 JSON）的会话：直接给了整条目标折线，此时锚点拖动会覆盖它，禁用
    targetMode: boolean;
}

// 与 measure/orient 一致的"占位"变换处理器：把默认的整模型变换压下去
class BendTransformHandler {
    activate() {}
    deactivate() {}
}

class BendTool {
    activate: () => void;
    deactivate: () => void;

    constructor(events: Events, scene: Scene, parent: HTMLElement, canvasContainer: Container) {
        // ---- UI（贴在画布上的工具条，样式沿用 select-toolbar）----
        const hint = new Label({ class: 'select-toolbar-label' });
        i18n.bindText(hint, 'bend.hint');

        // 状态行（建立会话 / 读入路径 / 失败原因）
        const status = new Label({ class: ['select-toolbar-label', 'bend-status'], text: '' });
        const setStatus = (key: string) => {
            status.text = key ? i18n.t(key) : '';
        };

        const ringsInput = new NumericInput({ class: 'bend-numeric', precision: 0, step: 4, value: 24, min: 4, max: 64 });
        const radiusInput = new NumericInput({ class: 'bend-numeric', precision: 4, step: 0.0005, value: 0.002 });

        const ringsLabel = new Label({ class: 'select-toolbar-label', text: 'Rings' });
        i18n.bindText(ringsLabel, 'bend.rings');
        const radiusLabel = new Label({ class: 'select-toolbar-label', text: 'Radius' });
        i18n.bindText(radiusLabel, 'bend.radius');

        const buildButton = new Button({ class: ['select-toolbar-button', 'bend-build'] });
        i18n.bindText(buildButton, 'bend.build');
        const applyButton = new Button({ class: ['select-toolbar-button', 'bend-apply'], enabled: false });
        i18n.bindText(applyButton, 'bend.apply');
        const clearButton = new Button({ class: ['select-toolbar-button', 'bend-clear'], enabled: false });
        i18n.bindText(clearButton, 'bend.clear');
        const anchorButton = new Button({ class: ['select-toolbar-button', 'bend-anchor'], enabled: false });
        i18n.bindText(anchorButton, 'bend.anchor');
        const loadButton = new Button({ class: ['select-toolbar-button', 'bend-load'] });
        i18n.bindText(loadButton, 'bend.load-path');

        const fileInput = document.createElement('input');
        fileInput.id = 'bend-path-file';
        fileInput.type = 'file';
        fileInput.accept = '.json,application/json';
        fileInput.style.display = 'none';

        const toolbar = new Container({ class: ['select-toolbar', 'select-toolbar-tool', 'bend-toolbar'], hidden: true });
        toolbar.dom.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
        });
        toolbar.append(hint);
        toolbar.append(status);
        toolbar.append(ringsLabel);
        toolbar.append(ringsInput);
        toolbar.append(radiusLabel);
        toolbar.append(radiusInput);
        toolbar.append(buildButton);
        toolbar.append(applyButton);
        toolbar.append(clearButton);
        toolbar.append(anchorButton);
        toolbar.append(loadButton);
        canvasContainer.append(toolbar);
        parent.appendChild(fileInput);

        // ---- 3D 内嵌覆盖层（环、折线、控制点）----
        const overlay = new ToolOverlay();

        // ---- gizmo ----
        const gizmo = new TranslateGizmo(scene.camera.camera, scene.gizmoLayer);
        const gizmoEntity = new Entity('bendRingHandle');
        const transformHandler = new BendTransformHandler();

        gizmo.on('render:update', () => {
            scene.forceRender = true;
        });
        gizmo.on('transform:start', () => {
            scene.forceRender = true;
        });
        gizmo.on('transform:move', () => {
            // gizmo 在世界空间里；换成 splat 局部空间（= splatData 的数据空间）后推给会话
            const session = current;
            if (!session || selectedRing < 0) {
                return;
            }
            mat.invert(session.splat.worldTransform);
            mat.transformPoint(gizmoEntity.getLocalPosition(), v);
            // 锚点模型：把"被拖到的位置"换成该锚点的位移，然后由位移沿弧长插出整条
            // 变形中心线，再反解每环刚体变换（见 bend-core 的锚点模型注释）。
            // 位移是有界的（最大就是拖动量），所以结构上不可能把高斯甩出去。
            const anchor = selectedRing;
            if (session.targetMode) {
                setStatus('bend.target-mode');
                return;
            }
            if (!session.path.anchorFlags[anchor]) {
                setStatus('bend.constraint-ring');
                return;
            }
            session.path.anchorDisp[anchor].sub2(v, session.path.rings[anchor]);
            session.path.ringTransformsFromAnchors(session.ringMats);
            session.dirty = true;
            updateLive();
        });
        gizmo.on('transform:end', () => {
            refreshGizmo();
            scene.forceRender = true;
        });

        // ---- 状态 ----
        let active = false;
        let splat: Splat = null;
        let controlPoints: Vec3[] = [];
        let selectedRing = -1;
        let current: BendSession = null;
        // 半自动通道读进来的目标折线（画出来给用户看）
        let targetPath: Vec3[] = [];
        // 用户是否动过半径输入（没动过就自动按柄长估）
        let radiusTouched = false;

        const updateButtons = () => {
            buildButton.enabled = !!splat && controlPoints.length >= 2;
            applyButton.enabled = !!current && current.dirty && !current.committed;
            clearButton.enabled = !!splat && (controlPoints.length > 0 || !!current);
            // 「锚点」按钮：把选中的那一环升级/降级成锚点（首尾两环恒为锚点）
            anchorButton.enabled = !!current && selectedRing > 0 && selectedRing < (current.path.length - 1);
            if (anchorButton.dom) {
                anchorButton.class[current && current.path.anchorFlags[selectedRing] ? 'add' : 'remove']('active');
            }
        };

        // 环当前（弯曲后）的局部坐标
        const ringLocal = (session: BendSession, i: number, out: Vec3) => {
            const m = session.ringMats[i] ?? identity();
            return transformPoint(m, session.path.rings[i], out);
        };

        const ringWorld = (session: BendSession, i: number, out: Vec3) => {
            ringLocal(session, i, out);
            session.splat.worldTransform.transformPoint(out, out);
            return out;
        };

        // 环圆圈的半径：取影响半径，但不小于环距的 35%，否则细柄上看不见。
        // **画和点选必须用同一个值**，否则用户点到的圈和他看到的圈不是同一个（踩过）。
        const ringCircleRadius = (session: BendSession, i: number) => {
            const rings = session.path.length;
            const spacing = rings > 1 ? session.path.totalLength() / (rings - 1) : 0;
            const base = Math.max(session.path.radius, spacing * 0.35);
            return i === 0 ? base * 0.7 : base;
        };

        // 环圆圈上第 s 个采样点的**世界坐标**（先本地构圆，再依次过环变换和实体变换）。
        // 覆盖层画的就是这条线，点选量的也是这条线。
        const ringCirclePoint = (session: BendSession, i: number, s: number, out: Vec3) => {
            const rr = ringCircleRadius(session, i);
            const tan = session.path.tangents[i] ?? new Vec3(0, 1, 0);
            if (Math.abs(tan.x) < 0.9) {
                right.set(1, 0, 0);
            } else {
                right.set(0, 1, 0);
            }
            right.cross(tan, right).normalize();
            upv.cross(tan, right).normalize();

            const ang = (s / RING_SEGMENTS) * Math.PI * 2;
            out.copy(session.path.rings[i])
            .addScaled(right, Math.cos(ang) * rr)
            .addScaled(upv, Math.sin(ang) * rr);
            const m = session.ringMats[i] ?? identity();
            transformPoint(m, out, out);
            session.splat.worldTransform.transformPoint(out, out);
            return out;
        };

        // 锚点方框第 s 个角（世界坐标）：绕环的局部正交基取 45°/135°/225°/315°
        const ringBoxPoint = (session: BendSession, i: number, s: number, halfDiag: number, out: Vec3) => {
            const tan = session.path.tangents[i] ?? new Vec3(0, 1, 0);
            if (Math.abs(tan.x) < 0.9) {
                right.set(1, 0, 0);
            } else {
                right.set(0, 1, 0);
            }
            right.cross(tan, right).normalize();
            upv.cross(tan, right).normalize();
            const ang = Math.PI * 0.25 + (s / 4) * Math.PI * 2;
            out.copy(session.path.rings[i])
            .addScaled(right, Math.cos(ang) * halfDiag)
            .addScaled(upv, Math.sin(ang) * halfDiag);
            const m = session.ringMats[i] ?? identity();
            transformPoint(m, out, out);
            session.splat.worldTransform.transformPoint(out, out);
            return out;
        };

        const refreshGizmo = () => {
            gizmo.detach();
            // 只有**锚点**才出现 gizmo：锚点之间的环是约束环，只负责分权重，不能单独拖
            if (!active || !current || selectedRing < 0 || !current.path.anchorFlags[selectedRing]) {
                return;
            }
            ringWorld(current, selectedRing, v);
            gizmoEntity.setLocalPosition(v);
            gizmo.attach(gizmoEntity);
        };

        // ---- 拾取：点击处的可见表面点（不依赖 sorter，两条渲染通路都能用）----
        const pickSurfacePoint = (offsetX: number, offsetY: number, out: Vec3) => {
            if (!splat) {
                return false;
            }
            const { splatData } = splat;
            const state = splatData.getProp('state') as Uint8Array;
            const opacity = splatData.getProp('opacity') as Float32Array;
            const px = splatData.getProp('x') as Float32Array;
            const py = splatData.getProp('y') as Float32Array;
            const pz = splatData.getProp('z') as Float32Array;
            const n = splatData.numSplats;

            const cw = scene.canvas.clientWidth;
            const ch = scene.canvas.clientHeight;

            mat.mul2(scene.camera.camera.projectionMatrix, scene.camera.camera.viewMatrix);
            mat.mul(splat.worldTransform);
            scene.camera.getRay(offsetX, offsetY, ray);

            const near: { t: number, w: number }[] = [];
            const far: { t: number, w: number }[] = [];

            for (let i = 0; i < n; i++) {
                if (state[i] & (State.deleted | State.locked)) {
                    continue;
                }
                const x = px[i], y = py[i], z = pz[i];
                vec4.set(x, y, z, 1);
                mat.transformVec4(vec4, vec4);
                if (vec4.w <= 0) {
                    continue;
                }
                const dx = Math.abs((vec4.x / vec4.w * 0.5 + 0.5) * cw - offsetX);
                const dy = Math.abs((-vec4.y / vec4.w * 0.5 + 0.5) * ch - offsetY);
                if (dx >= PICK_RADIUS_FAR || dy >= PICK_RADIUS_FAR) {
                    continue;
                }
                v.set(x, y, z);
                splat.worldTransform.transformPoint(v, v);
                const dist = v.sub(ray.origin).dot(ray.direction);
                if (!(dist > 0)) {
                    continue;
                }
                const entry = { t: dist, w: opacity ? 1 / (1 + Math.exp(-opacity[i])) : 1 };
                far.push(entry);
                if (dx < PICK_RADIUS && dy < PICK_RADIUS) {
                    near.push(entry);
                }
            }

            const candidates = near.length > 0 ? near : far;
            if (candidates.length === 0) {
                return false;
            }

            candidates.sort((l, r) => l.t - r.t);
            let transmittance = 1;
            let total = 0;
            for (const cand of candidates) {
                cand.w *= transmittance;
                total += cand.w;
                transmittance *= 1 - Math.min(0.99, cand.w);
                if (transmittance < 0.05) {
                    break;
                }
            }
            let accum = 0;
            let median = candidates[candidates.length - 1].t;
            for (const cand of candidates) {
                accum += cand.w;
                if (accum >= total * 0.5) {
                    median = cand.t;
                    break;
                }
            }

            v.copy(ray.direction).mulScalar(median).add(ray.origin);
            mat.invert(splat.worldTransform);
            mat.transformPoint(v, out);
            return true;
        };

        // ---- 会话：建立 / 撤销 ----
        const cancelSession = () => {
            const session = current;
            current = null;
            selectedRing = -1;
            targetPath = [];
            refreshGizmo();
            if (!session || session.committed) {
                return;
            }
            // 还原索引 + 归还调色板槽（矩阵是单位阵，画面上本来就没变化）
            const indices = session.splat.transformTexture.lock() as Uint16Array;
            for (let i = 0; i < session.rows.length; i++) {
                indices[session.rows[i]] = session.prevIdx[i];
            }
            session.splat.transformTexture.unlock();
            session.splat.transformPalette.free(session.count);
            scene.forceRender = true;
        };

        const updateLive = () => {
            const session = current;
            if (!session) {
                return;
            }
            session.path.buildMatrices(session.ringMats, session.oldMats, session.matrices);
            session.splat.transformPalette.setTransformsBulk(session.base, session.matrices);
            updateButtons();
            refreshGizmo();
            scene.forceRender = true;
        };

        /**
         * 建立会话：算影响集、分配调色板、写索引（矩阵先给单位阵 ⇒ 画面不变）。
         * 返回错误 key，成功返回 null。
         */
        const buildSession = (points: Vec3[], ringCount: number, radius: number): string | null => {
            if (!splat) {
                return 'bend.no-splat';
            }
            cancelSession();

            const path = new BendPath(points, ringCount, radius);
            // 默认锚点：首尾 + 中段两个（影响范围更局部）
            path.initAnchors();
            const { splatData } = splat;
            const px = splatData.getProp('x') as Float32Array;
            const py = splatData.getProp('y') as Float32Array;
            const pz = splatData.getProp('z') as Float32Array;
            const state = splatData.getProp('state') as Uint8Array;

            const affect = path.computeAffect(px, py, pz, splatData.numSplats, state, State.deleted | State.locked);
            if (affect.length === 0) {
                return 'bend.nothing-in-radius';
            }

            const rings = path.length;
            const stride = rings * SLOTS_PER_RING;

            // 受影响的旧调色板索引（一般只有 0）；>MAX_OLD_SLOTS 时无法在 65535 个槽里
            // 同时表达"旧变换 × 新形变"，让用户先处理
            const indices = splat.transformTexture.lock() as Uint16Array;
            const oldSlotMap = new Map<number, number>();
            for (let i = 0; i < affect.rows.length; i++) {
                const prev = indices[affect.rows[i]];
                if (!oldSlotMap.has(prev)) {
                    if (oldSlotMap.size >= MAX_OLD_SLOTS) {
                        splat.transformTexture.unlock();
                        return 'bend.too-many-slots';
                    }
                    oldSlotMap.set(prev, oldSlotMap.size);
                }
            }

            const count = oldSlotMap.size * stride;
            if (splat.transformPalette.capacity < count) {
                splat.transformTexture.unlock();
                return 'bend.too-many-slots';
            }

            const base = splat.transformPalette.alloc(count);

            const prevIdx = new Uint16Array(affect.rows.length);
            const nextIdx = new Uint16Array(affect.rows.length);
            for (let i = 0; i < affect.rows.length; i++) {
                const row = affect.rows[i];
                const prev = indices[row];
                const slot = oldSlotMap.get(prev);
                // 槽布局 = 旧槽 × 环 × 轴向档 × 径向档
                const local = (affect.ring[i] * AXIAL_BINS + affect.axial[i]) * RADIAL_BINS + affect.radial[i];
                prevIdx[i] = prev;
                nextIdx[i] = base + slot * stride + local;
                indices[row] = nextIdx[i];
            }
            splat.transformTexture.unlock();

            // 旧槽矩阵（叠加用）
            const oldMats: Float32Array[] = [];
            oldSlotMap.forEach((_slot, prev) => {
                splat.transformPalette.getTransform(prev, mat4);
                oldMats.push(mat4ToRows(mat4));
            });

            const ringMats: Float32Array[] = [];
            for (let i = 0; i < rings; i++) {
                ringMats.push(identity());
            }

            const matrices = new Float32Array(count * 12);
            path.buildMatrices(ringMats, oldMats, matrices);
            splat.transformPalette.setTransformsBulk(base, matrices);

            current = {
                splat,
                path,
                affect,
                base,
                stride,
                count,
                oldMats,
                rows: affect.rows,
                prevIdx,
                nextIdx,
                matrices,
                ringMats,
                dirty: false,
                committed: false,
                targetMode: false
            };

            selectedRing = -1;
            updateButtons();
            refreshGizmo();
            scene.forceRender = true;
            return null;
        };

        // ---- 提交（入历史，可撤销）----
        const commit = () => {
            const session = current;
            if (!session || session.committed || !session.dirty) {
                return;
            }

            // 受影响行必须被选中，否则updatePositions 不会刷新它们的中心/排序键
            const numSplats = session.splat.splatData.numSplats;
            const mask = new Uint8Array(numSplats);
            for (let i = 0; i < session.rows.length; i++) {
                mask[session.rows[i]] = 255;
            }

            const op = new BendPaletteOp({
                splat: session.splat,
                base: session.base,
                count: session.count,
                rows: session.rows.slice(),
                prevIdx: session.prevIdx.slice(),
                nextIdx: session.nextIdx.slice(),
                matrices: session.matrices.slice()
            });

            // suppressOp=true：画面已经实时改过了，不要再跑一次 do()
            events.fire('edit.add', new MultiOp([new SelectOp(session.splat, 'set', mask), op]), true);

            session.committed = true;
            current = null;
            selectedRing = -1;
            controlPoints = [];
            targetPath = [];
            refreshGizmo();
            updateButtons();
            scene.forceRender = true;
        };

        // ---- 半自动通道：读 JSON（source/target 两条折线）----
        const loadPathJson = (text: string) => {
            let doc: any;
            try {
                doc = JSON.parse(text);
            } catch (err) {
                setStatus('bend.path-load-failed');
                return;
            }
            // 允许三种形态：{source,target} / {rings} / {stalks:[{source,target}]}
            const stalk = Array.isArray(doc.stalks) && doc.stalks.length > 0 ? doc.stalks[0] : doc;
            const toVecs = (list: any) => (Array.isArray(list) ? list.map((p: any) => new Vec3(p[0], p[1], p[2])) : []);
            const src = toVecs(stalk.source ?? stalk.rings);
            const tgt = toVecs(stalk.target);

            if (src.length < 2) {
                setStatus('bend.path-load-failed');
                return;
            }

            const radius = typeof stalk.radius === 'number' ? stalk.radius : radiusInput.value;
            radiusInput.value = radius;
            const ringCount = clamp(src.length, 4, 64);
            ringsInput.value = ringCount;

            controlPoints = src.map(p => p.clone());
            const err = buildSession(src, ringCount, radius);
            if (err) {
                setStatus(err);
                return;
            }

            if (tgt.length >= 2) {
                // 目标折线长度对齐到环数（多退少补）
                const n = current.path.length;
                const targets: Vec3[] = [];
                const last = tgt.length - 1;
                for (let i = 0; i < n; i++) {
                    const t = last === 0 ? 0 : (i / (n - 1)) * last;
                    const i0 = Math.floor(t);
                    const i1 = Math.min(last, i0 + 1);
                    targets.push(new Vec3().lerp(tgt[i0], tgt[i1], t - i0));
                }
                current.path.ringTransformsFromTargets(targets, current.ringMats);
                current.dirty = true;
                targetPath = targets;
                current.targetMode = true;
                updateLive();
            }

            setStatus('bend.path-loaded');
        };

        fileInput.addEventListener('change', () => {
            const file = fileInput.files?.[0];
            if (!file) {
                return;
            }
            const reader = new FileReader();
            reader.onload = () => loadPathJson(String(reader.result ?? ''));
            reader.readAsText(file);
            fileInput.value = '';
        });

        loadButton.on('click', () => fileInput.click());
        buildButton.on('click', () => {
            if (controlPoints.length < 2) {
                return;
            }
            const rings = clamp(Math.round(ringsInput.value || 24), 4, 64);
            let radius = radiusInput.value;
            if (!radiusTouched || !(radius > 0)) {
                // 用户没动过半径 => 按路径长度的 3% 自动估一个。
                // 模型单位是任意的（一份数据 1 unit = 1 m，另一份可能是 1 cm），所以默认值
                // 不能写死成"米"，只能按柄自身的长度定。
                radius = Math.max(1e-6, 0.03 * new BendPath(controlPoints, rings, 1e-6).totalLength());
                radiusInput.value = radius;
            }
            const err = buildSession(controlPoints, rings, radius);
            setStatus(err ?? 'bend.ready');
        });
        anchorButton.on('click', () => {
            const session = current;
            if (!session || selectedRing <= 0 || selectedRing >= session.path.length - 1) {
                return;
            }
            const isAnchor = session.path.toggleAnchor(selectedRing);
            setStatus(isAnchor ? 'bend.anchor-selected' : 'bend.constraint-ring');
            updateButtons();
            refreshGizmo();
            scene.forceRender = true;
        });
        applyButton.on('click', commit);
        clearButton.on('click', () => {
            cancelSession();
            controlPoints = [];
            updateButtons();
            scene.forceRender = true;
        });

        ringsInput.on('change', () => {
            // 改环数必须重建（槽布局跟着变）
            if (current && !current.committed && controlPoints.length >= 2) {
                buildSession(controlPoints, clamp(Math.round(ringsInput.value || 24), 4, 64), radiusInput.value);
            }
        });
        radiusInput.on('change', () => {
            radiusTouched = true;
            if (current && !current.committed && controlPoints.length >= 2) {
                buildSession(controlPoints, clamp(Math.round(ringsInput.value || 24), 4, 64), radiusInput.value);
            }
        });

        // ---- 覆盖层：环 + 折线 + 控制点 + 目标折线 ----
        overlay.provider = (writer: OverlayWriter) => {
            if (!active) {
                return;
            }

            // 目标折线（半自动通道）
            if (targetPath.length > 1 && splat) {
                for (let i = 0; i < targetPath.length - 1; i++) {
                    splat.worldTransform.transformPoint(targetPath[i], a);
                    splat.worldTransform.transformPoint(targetPath[i + 1], b);
                    writer.segment(a, b);
                }
            }

            // 控制点
            for (const p of controlPoints) {
                splat.worldTransform.transformPoint(p, a);
                writer.dot(a);
            }

            const session = current;
            if (!session) {
                return;
            }

            const rings = session.path.length;

            for (let i = 0; i < rings; i++) {
                ringWorld(session, i, a);
                // 折线
                if (i > 0) {
                    ringWorld(session, i - 1, b);
                    writer.segment(b, a);
                }
                // 圆环：与点选共用 ringCirclePoint，保证"看到的圈"就是"点得到的圈"
                for (let s = 0; s < RING_SEGMENTS; s++) {
                    ringCirclePoint(session, i, s, w);
                    const p0 = w.clone();
                    ringCirclePoint(session, i, (s + 1) % RING_SEGMENTS, w);
                    writer.segment(p0, w);
                }

                // 锚点：额外套一个方框（可拖），和约束环的圆圈区分开
                if (session.path.anchorFlags[i]) {
                    const boxR = ringCircleRadius(session, i) * 1.35;
                    for (let s = 0; s < 4; s++) {
                        ringBoxPoint(session, i, s, boxR, w);
                        const q0 = w.clone();
                        ringBoxPoint(session, i, (s + 1) % 4, boxR, w);
                        writer.segment(q0, w);
                    }
                    writer.dot(a);
                }
            }
        };

        // ---- 指针：放控制点 / 选环 ----
        const isPrimary = (e: PointerEvent) => (e.pointerType === 'mouse' ? e.button === 0 : e.isPrimary);
        let clicked = false;
        let clickX = 0;
        let clickY = 0;

        const pointerdown = (e: PointerEvent) => {
            if (!clicked && isPrimary(e)) {
                clicked = true;
                clickX = e.offsetX;
                clickY = e.offsetY;
            }
        };

        const pointermove = (e: PointerEvent) => {
            if (clicked && Math.hypot(e.offsetX - clickX, e.offsetY - clickY) > CLICK_TOLERANCE) {
                clicked = false;
            }
        };

        // 屏幕点选：命中的是**画出来的那个圆圈**（圆周折线 + 圆心），不是只有圆心。
        // 只量圆心是第一次实现的做法：用户点在圈线上（圈半径动辄几十像素）永远命中不到，
        // 于是"点了环却又落了一个控制点"。
        const pickRing = (px: number, py: number): number => {
            const session = current;
            if (!session) {
                return -1;
            }
            const cam = scene.camera;
            const cameraPos = cam.mainCamera.getPosition();
            const cameraFwd = cam.mainCamera.forward;
            const cw = canvasContainer.dom.clientWidth;
            const ch = canvasContainer.dom.clientHeight;
            const sp = new Vec3();
            const tmp = new Vec3();

            const project = (p: Vec3) => {
                if (tmp.sub2(p, cameraPos).dot(cameraFwd) <= 0) {
                    return false;
                }
                cam.worldToScreen(p, sp);
                sp.x *= cw;
                sp.y *= ch;
                return Number.isFinite(sp.x) && Number.isFinite(sp.y);
            };

            const sx = new Array<number>(RING_SEGMENTS);
            const sy = new Array<number>(RING_SEGMENTS);
            let best = -1;
            let bestD = RING_PICK_PX;

            for (let i = 0; i < session.path.length; i++) {
                ringWorld(session, i, v);
                if (!project(v)) {
                    continue;
                }
                const cx = sp.x;
                const cy = sp.y;
                // 点圆心也算命中
                let d = Math.hypot(cx - px, cy - py);

                let ok = 0;
                for (let s = 0; s < RING_SEGMENTS; s++) {
                    ringCirclePoint(session, i, s, w);
                    if (project(w)) {
                        sx[s] = sp.x;
                        sy[s] = sp.y;
                        ok++;
                    } else {
                        sx[s] = NaN;
                        sy[s] = NaN;
                    }
                }
                if (ok >= 3) {
                    for (let s = 0; s < RING_SEGMENTS; s++) {
                        const j = (s + 1) % RING_SEGMENTS;
                        if (!Number.isFinite(sx[s]) || !Number.isFinite(sx[j])) {
                            continue;
                        }
                        d = Math.min(d, segDist2d(px, py, sx[s], sy[s], sx[j], sy[j]));
                    }
                }

                if (d < bestD) {
                    bestD = d;
                    best = i;
                }
            }
            return best;
        };

        const pointerup = (e: PointerEvent) => {
            if (!splat || !clicked || !isPrimary(e)) {
                return;
            }
            clicked = false;

            const session = current;
            if (session) {
                // 点中环 => 选中它（gizmo 出现）
                const hit = pickRing(clickX, clickY);
                if (hit >= 0) {
                    selectedRing = hit;
                    setStatus(current.path.anchorFlags[hit] ? 'bend.anchor-selected' : 'bend.constraint-ring');
                    updateButtons();
                    refreshGizmo();
                    scene.forceRender = true;
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }

                // 没点中环：默认只是取消选中，**绝不能**顺手落一个控制点把会话取消掉
                // （要加控制点请按住 Alt / Shift，或先「清空」）
                if (!e.altKey && !e.shiftKey) {
                    if (selectedRing >= 0) {
                        selectedRing = -1;
                        refreshGizmo();
                    }
                    scene.forceRender = true;
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
            }

            // 放控制点（无会话时；或按住 Alt/Shift 追加）
            if (controlPoints.length >= MAX_CONTROL_POINTS) {
                return;
            }
            if (pickSurfacePoint(clickX, clickY, v)) {
                if (session) {
                    cancelSession();
                }
                controlPoints.push(v.clone());
                updateButtons();
                scene.forceRender = true;
                e.preventDefault();
                e.stopPropagation();
            }
        };

        // ---- 工具激活/停用 ----
        const updateGizmoSize = () => {
            const { camera, canvas } = scene;
            if (camera.ortho) {
                gizmo.size = 1125 / canvas.clientHeight;
            } else {
                gizmo.size = 1200 / Math.max(canvas.clientWidth, canvas.clientHeight);
            }
        };
        updateGizmoSize();
        events.on('camera.resize', updateGizmoSize);
        events.on('camera.ortho', updateGizmoSize);

        /**
         * 只读自检钩子（`docs/verify/verify-bend.cjs` 用）。
         *
         * 为什么要有：这个工具的状态（有几个控制点、当前选中第几环、会不会被一次
         * 误点取消）从 DOM 里看不出来，而"点环变成了加控制点"正是这类回归。
         * 暴露一个只读快照，比在验收里猜 DOM 便宜得多。
         */
        events.function('bend.state', () => {
            const ringsScreen: number[][] = [];
            let maxDisp = 0;
            if (current) {
                const cw = canvasContainer.dom.clientWidth;
                const ch = canvasContainer.dom.clientHeight;
                const sp = new Vec3();
                for (let i = 0; i < current.path.length; i++) {
                    ringWorld(current, i, v);
                    scene.camera.worldToScreen(v, sp);
                    ringsScreen.push([sp.x * cw, sp.y * ch]);
                }

                // 位移上界：抽一批受影响的高斯，按各自槽矩阵算"会被搬到多远"。
                // 这是"弯曲部分飞出去"这类问题的直接观测量（2026-11-07 实测到过一次：
                // 轴向用绝对矩阵线性插值时，中间档把高斯甩到 90 mm 外）。
                const { splatData } = current.splat;
                const px = splatData.getProp('x') as Float32Array;
                const py = splatData.getProp('y') as Float32Array;
                const pz = splatData.getProp('z') as Float32Array;
                const indices = current.splat.transformTexture.lock() as Uint16Array;
                const step = Math.max(1, Math.floor(current.rows.length / 2000));
                for (let r = 0; r < current.rows.length; r += step) {
                    const row = current.rows[r];
                    const slot = indices[row];
                    if (!slot) {
                        continue;
                    }
                    current.splat.transformPalette.getTransform(slot, mat4);
                    const m = mat4ToRows(mat4);
                    const x = px[row], y = py[row], z = pz[row];
                    const mx = m[0] * x + m[1] * y + m[2] * z + m[3];
                    const my = m[4] * x + m[5] * y + m[6] * z + m[7];
                    const mz = m[8] * x + m[9] * y + m[10] * z + m[11];
                    maxDisp = Math.max(maxDisp, Math.hypot(mx - x, my - y, mz - z));
                }
                current.splat.transformTexture.unlock();
            }
            const ringPos: number[][] = [];
            if (current) {
                for (let i = 0; i < current.path.length; i++) {
                    ringLocal(current, i, v);
                    ringPos.push([v.x, v.y, v.z]);
                }
            }
            return {
                active,
                hasSplat: !!splat,
                controlPoints: controlPoints.length,
                rings: current ? current.path.length : 0,
                anchors: current ? current.path.anchorIndices() : [],
                ringPos,
                selected: selectedRing,
                dirty: current ? current.dirty : false,
                maxDisp,
                ringsScreen
            };
        });

        /**
         * 验收用：直接给某个锚点一个位移（等价于用 gizmo 拖它）。
         * 只在 `docs/verify/verify-bend.cjs` 里用，走的和 gizmo transform:move 完全同一条路。
         */
        events.function('bend.dragAnchor', (index: number, dx: number, dy: number, dz: number) => {
            if (!current || !current.path.anchorFlags[index]) {
                return false;
            }
            current.path.anchorDisp[index].set(dx, dy, dz);
            current.path.ringTransformsFromAnchors(current.ringMats);
            current.dirty = true;
            updateLive();
            return true;
        });

        events.on('selection.changed', (selection: Splat) => {
            if (active && selection !== splat) {
                events.fire('tool.deactivate');
            }
            splat = selection;
        });

        this.activate = () => {
            active = true;
            splat = events.invoke('selection') as Splat;
            controlPoints = [];
            targetPath = [];
            current = null;
            selectedRing = -1;
            updateButtons();
            refreshGizmo();

            canvasContainer.dom.addEventListener('pointerdown', pointerdown);
            canvasContainer.dom.addEventListener('pointermove', pointermove);
            canvasContainer.dom.addEventListener('pointerup', pointerup, true);
            toolbar.hidden = false;
            parent.style.display = 'block';
            parent.classList.add('noevents');

            events.fire('transformHandler.push', transformHandler);
            scene.add(overlay);
            scene.forceRender = true;
        };

        this.deactivate = () => {
            active = false;
            // 没提交的会话一律撤回（不留下"看着变了但历史里没有"的状态）
            cancelSession();
            controlPoints = [];
            targetPath = [];
            selectedRing = -1;
            refreshGizmo();
            updateButtons();

            canvasContainer.dom.removeEventListener('pointerdown', pointerdown);
            canvasContainer.dom.removeEventListener('pointermove', pointermove);
            canvasContainer.dom.removeEventListener('pointerup', pointerup, true);
            toolbar.hidden = true;
            parent.style.display = 'none';
            parent.classList.remove('noevents');

            events.fire('transformHandler.pop');
            scene.remove(overlay);
            scene.forceRender = true;
        };
    }
}

export { BendTool };
