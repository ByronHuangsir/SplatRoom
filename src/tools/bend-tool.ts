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
            session.path.ringTransformsFromHandle(session.ringMats, selectedRing, v, session.ringMats);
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

        const refreshGizmo = () => {
            gizmo.detach();
            if (!active || !current || selectedRing < 0) {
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
                committed: false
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
            const spacing = rings > 1 ? session.path.totalLength() / (rings - 1) : 0;
            // 圆的半径：取影响半径，但不小于环距的 35%，否则细柄上看不见
            const circleRadius = Math.max(session.path.radius, spacing * 0.35);

            for (let i = 0; i < rings; i++) {
                ringWorld(session, i, a);
                // 折线
                if (i > 0) {
                    ringWorld(session, i - 1, b);
                    writer.segment(b, a);
                }
                // 圆环：用切线构造正交基
                const tan = session.path.tangents[i] ?? new Vec3(0, 1, 0);
                if (Math.abs(tan.x) < 0.9) {
                    right.set(1, 0, 0);
                } else {
                    right.set(0, 1, 0);
                }
                right.cross(tan, right).normalize();
                upv.cross(tan, right).normalize();

                const rr = i === 0 ? circleRadius * 0.7 : circleRadius;
                for (let s = 0; s < RING_SEGMENTS; s++) {
                    const t0 = (s / RING_SEGMENTS) * Math.PI * 2;
                    const t1 = ((s + 1) / RING_SEGMENTS) * Math.PI * 2;
                    w.copy(right).mulScalar(Math.cos(t0) * rr).add(upv.clone().mulScalar(Math.sin(t0) * rr)).add(a);
                    const p1 = w.clone();
                    w.copy(right).mulScalar(Math.cos(t1) * rr).add(upv.clone().mulScalar(Math.sin(t1) * rr)).add(a);
                    writer.segment(p1, w);
                }

                // 每 4 环一个点，方便看清走向
                if (i % 4 === 0) {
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

        const pointerup = (e: PointerEvent) => {
            if (!splat || !clicked || !isPrimary(e)) {
                return;
            }
            clicked = false;

            // 1) 先看点中了哪个环
            const session = current;
            if (session) {
                const cameraPos = scene.camera.mainCamera.getPosition();
                const cameraFwd = scene.camera.mainCamera.forward;
                let best = -1;
                let bestDist = RING_PICK_PX;
                const screen = new Vec3();
                for (let i = 0; i < session.path.length; i++) {
                    ringWorld(session, i, v);
                    // 相机背后的投影会镜像，必须剔除
                    if (v.sub(cameraPos).dot(cameraFwd) <= 0) {
                        continue;
                    }
                    scene.camera.worldToScreen(v, screen);
                    const sx = screen.x * canvasContainer.dom.clientWidth;
                    const sy = screen.y * canvasContainer.dom.clientHeight;
                    const d = Math.hypot(sx - clickX, sy - clickY);
                    if (d < bestDist) {
                        bestDist = d;
                        best = i;
                    }
                }
                if (best >= 0) {
                    selectedRing = best;
                    refreshGizmo();
                    scene.forceRender = true;
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
            }

            // 2) 否则当作放置控制点（有会话时先取消它）
            if (controlPoints.length >= MAX_CONTROL_POINTS) {
                return;
            }
            if (pickSurfacePoint(clickX, clickY, v)) {
                if (session) {
                    cancelSession();
                }
                controlPoints.push(v.clone());
                // 半径自动估一次
                if (!(radiusInput.value > 0) && controlPoints.length === 2) {
                    radiusInput.value = Math.max(1e-5, controlPoints[0].distance(controlPoints[1]) * 0.05);
                }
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
