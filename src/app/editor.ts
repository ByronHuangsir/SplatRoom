import { MemoryFileSystem } from '@playcanvas/splat-transform';
import { Asset, Color, GSplatData, GSplatResource, Mat4, path, Quat, Texture, Vec3, Vec4 } from 'playcanvas';

import { serializeGrade, deserializeGrade } from './color-grade-file';
import { EditHistory } from '../core/edit-history';
import { SelectAllOp, SelectNoneOp, SelectInvertOp, SelectOp, SelectRangeOp, HideSelectionOp, UnhideAllOp, DeleteSelectionOp, UndeleteSelectionOp, ResetOp, MultiOp, AddSplatOp, SurfaceRefineOp, EditOp } from '../core/edit-ops';
import { Events } from '../core/events';
import { healInpaint, getSelectedIndices, HealParams } from '../core/heal-inpaint';
import { getDepthSelection, getScreenRange, getScreenSelection } from '../core/selection-flags';
import { detectProblems, applyFix, PlanarFixParams, PlanarFixSession } from '../geometry/planar-fix';
import { semanticSelect } from '../geometry/semantic-select';
import { refineSurface, refineSurfaceLevel2, SurfaceRefineLevel2Params } from '../geometry/surface-refiner';
import { MappedReadFileSystem } from '../io/index';
import { BlobFileSystem } from '../io/write/blob-file-system';
import { CropBox, CropBoxConfig } from '../scene/crop-box';
import { Element, ElementType } from '../scene/element';
import type { GridPlane } from '../scene/infinite-grid';
import { Scene } from '../scene/scene';
import { selectDepthBand } from '../splat/selection-band';
import type { SelectionRegionSpec } from '../splat/selection-core';
import { DepthTravel, RangeProjectionCache, SelectionRangeRegion, SelectionRangeView, createRangeCache, regionFromSpec, selectRange, selectRangeFromCache, rangeDistances, screenWindow, tailFractions, vec3Like, viewExtentFromBound, viewExtentFromSplats } from '../splat/selection-range';
import { prepareSlot, prewarmSplats, workerAnalyze, workerSelect } from '../splat/selection-worker-client';
import { Splat } from '../splat/splat';
import { computeSplatEllipse2D } from '../splat/splat-ellipse2d';
import { invert3x3, pixelRayDirection, splatFrontDistance, viewDepthRate } from '../splat/splat-front-depth';
import { writeSplatFile } from '../splat/splat-serialize';
import { State, SelectionOp } from '../splat/splat-state';
import { resetUnifiedEffect } from '../splat/unified-material';
import { i18n } from '../ui/localization';

const removeExtension = (filename: string) => {
    return filename.substring(0, filename.length - path.getExtension(filename).length);
};

/**
 * 环模式（camera.mode === 'rings'）下"只选表面"的薄壳厚度，按模型自身深度范围取比例。
 * 1% 是拿 93 万点房间扫描（深度范围 ~3m → 3cm 壳）与 13M 合并场景试出来的：
 * 再薄会把同一层表面切掉一半，再厚就等于穿透了。
 */
const SURFACE_SHELL = 0.01;

/** 环模式"表面层"的厚度：模型对角线（2×halfExtents）的百分比，越小越只留最前那一层。 */
const RINGS_SURFACE_PCT = 0.05;

// ---- crop box events (SplatRoom) ------------------------------------------
let _cropBox: CropBox | null = null;

/**
 * 把相机取景到"刚好框住裁剪盒"（用户 2026-10-02 建议②的"缩放动作"）。
 *
 * 为什么需要：`initializeFromSplats` 给出的是**包住整个模型**的盒，而模型尺度常常远大于当前视野
 * （用户那份扫描件 ~8600 单位宽）。沿用旧行为时，用户必须把相机拉远才看得见盒子的边 —— 而拉远之后
 * 引擎会按"最小像素尺寸"（默认 2 px）成片剔除高斯，模型反而看不见了（现场实测画出的高斯数
 * 754,834 → 7,701，24 倍塌陷）。所以初始化后判断一次：**盒子不在视野里就把相机取景到框住它**。
 *
 * 只做"该做时才做"：盒子的包围球在当前视野内放得下、且相机不在盒内时，**不动相机**（幂等）。
 * 逃生门：`window.__SPLATROOM_CROP_ZOOM__ = false` 关闭这个自动缩放。
 */
const fitCameraToCropBox = (scene: Scene, box: CropBox) => {
    if ((globalThis as any).__SPLATROOM_CROP_ZOOM__ === false) {
        return;
    }
    const cc = scene.camera?.camera as any;
    if (!cc?.entity) {
        return;
    }
    const center = box.center.clone();
    const radius = box.extent.length();            // extent 是半长 ⇒ 这是半对角线
    if (!Number.isFinite(radius) || radius <= 0) {
        return;
    }
    const camPos = cc.entity.getPosition();
    const dist = camPos.distance(center);
    const fovY = Math.tan((cc.fov * Math.PI / 180) * 0.5);
    const halfH = fovY * Math.max(dist, 1e-3);
    const halfW = halfH * (cc.aspectRatio || 1);
    const fits = radius <= Math.min(halfH, halfW) * 0.8;
    const inside = dist < radius * 1.2;            // 相机在盒内（"太靠近中心"）
    if (!fits || inside) {
        scene.camera.focus({ focalPoint: center, radius: radius * 1.15, speed: 0 });
    }
};

const registerCropBoxEvents = (events: Events, getScene: () => Scene | null) => {
    events.function('cropBox', () => _cropBox);
    events.function('cropBox.getState', () => (_cropBox ? _cropBox.toConfig() : null));
    events.on('cropBox.initialize', () => {
        const scene = getScene();
        if (!scene) return;
        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        if (!_cropBox) {
            _cropBox = new CropBox(); scene.add(_cropBox);
        }
        const ok = _cropBox.initializeFromSplats(splats);
        if (!ok) _cropBox.setState(new Vec3(0, 0, 0), new Vec3(1, 1, 1), new Quat());
        // 建议②：初始盒要在当前视角内看得见（必要时做一次取景缩放），否则用户得先拉远 —— 一拉远
        // 模型就被最小像素剔除抹掉了。见上面 fitCameraToCropBox 的说明。
        fitCameraToCropBox(scene, _cropBox);
        events.fire('cropBox.changed');
    });
    events.on('cropBox.setVisible', (v: boolean) => {
        if (_cropBox) _cropBox.visible = v;
    });
    events.on('cropBox.setClipping', (v: boolean) => {
        if (_cropBox) _cropBox.enabled = v;
    });
    events.on('cropBox.setPreview', (v: boolean) => {
        if (_cropBox) _cropBox.preview = v;
    });
    events.on('cropBox.setSoftEdge', (v: number) => {
        if (_cropBox) _cropBox.softEdge = v;
    });
    events.on('cropBox.orientToPCA', () => {
        if (!_cropBox) return;
        const scene = getScene(); if (!scene) return;
        _cropBox.orientToPCA(scene.getElementsByType(ElementType.splat) as Splat[]);
    });
    events.function('cropBox.countSplats', () => {
        if (!_cropBox) return { inside: 0, total: 0 };
        const scene = getScene(); if (!scene) return { inside: 0, total: 0 };
        return _cropBox.countSplatsInside(scene.getElementsByType(ElementType.splat) as Splat[]);
    });
    events.on('cropBox.load', (config: CropBoxConfig) => {
        const scene = getScene(); if (!scene) return;
        if (!_cropBox) {
            _cropBox = new CropBox(); scene.add(_cropBox);
        }
        _cropBox.fromConfig(config);
    });
    events.function('cropBox.hasConfig', () => _cropBox !== null);
    events.on('scene.clear', () => {
        const scene = getScene();
        if (_cropBox) {
            if (scene) scene.remove(_cropBox); _cropBox = null;
        }
        // 同一个理由：清空场景时把特效状态复位，避免它跨会话残留
        // （见 `scene.elementAdded` 里那段说明与 `_tmp/probe-effect-fade.cjs` 的实测）。
        if (scene) resetUnifiedEffect(scene);
    });
};

// ---- surface refine events (SplatRoom) ------------------------------------

const registerSurfaceRefineEvents = (events: Events, editHistory: EditHistory, getScene: () => Scene | null) => {
    // ---- apply ----
    events.on('surfaceRefine.apply', async (options: { strength: number; edgeSplit: boolean; removeScatter: boolean }) => {
        console.log('[SurfaceRefine] apply called with', options);
        const scene = getScene();
        if (!scene) {
            console.warn('[SurfaceRefine] scene is null, aborting'); return;
        }

        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        if (splats.length === 0) {
            console.warn('[SurfaceRefine] no splats in scene, aborting'); return;
        }

        console.log(`[SurfaceRefine] processing ${splats.length} splat(s) with ${splats[0]?.splatData?.numSplats ?? 0} gaussians`);
        events.fire('progressStart', i18n.t('panel.surface-refine.progress'), false);

        try {
            const allOps: SurfaceRefineOp[] = [];

            for (const splat of splats) {
                const device = splat.scene.app.graphicsDevice;

                const undoResource = new GSplatResource(device, splat.splatData);
                const undoAsset = new Asset('surface-undo', 'gsplat', {
                    url: `surface-undo-${Date.now()}-${splat.name || 'splat'}`,
                    filename: splat.name || 'splat'
                });
                undoAsset.resource = undoResource;
                undoAsset.loaded = true;
                undoAsset.loading = false;
                splat.scene.app.assets.add(undoAsset);

                const { asset, result } = await refineSurface(splat, options);
                console.log('[SurfaceRefine] result:', result);

                const op = new SurfaceRefineOp(splat, asset, undoAsset);
                allOps.push(op);

                (op as any).__result = result;
            }

            if (allOps.length === 1) {
                await editHistory.add(allOps[0]);
                events.fire('surfaceRefine.result', (allOps[0] as any).__result);
            } else {
                const multiOp = new MultiOp(allOps);
                await editHistory.add(multiOp);
                for (const op of allOps) {
                    events.fire('surfaceRefine.result', (op as any).__result);
                }
            }

            scene.forceRender = true;
        } catch (err) {
            console.error('Surface refine failed:', err);
            // Surface-refine failing silently looks like "the button does
            // nothing" (no history entry, no visual change). Surface the real
            // error so it can be reported instead of swallowed.
            const stackLines = (err as any)?.stack?.split('\n').slice(0, 6).join('\n') ?? '';
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('panel.surface-refine.title'),
                message: `'${(err as any)?.message ?? err}'\n\n${stackLines}`
            });
        } finally {
            events.fire('progressEnd');
        }
    });

    // ---- Level 2 surface refine: edge smoothing + scatter cleanup ----
    events.on('surfaceRefine.level2', async (params: SurfaceRefineLevel2Params) => {
        const scene = getScene();
        if (!scene) return;
        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        if (splats.length === 0) return;

        events.fire('startSpinner');
        try {
            const allOps: SurfaceRefineOp[] = [];

            for (const splat of splats) {
                const device = splat.scene.app.graphicsDevice;
                const undoResource = new GSplatResource(device, splat.splatData);
                const undoAsset = new Asset('surface-l2-undo', 'gsplat', {
                    url: `surface-l2-undo-${Date.now()}-${splat.name || 'splat'}`,
                    filename: splat.name || 'splat'
                });
                undoAsset.resource = undoResource;
                undoAsset.loaded = true;
                undoAsset.loading = false;
                splat.scene.app.assets.add(undoAsset);

                const newData = await refineSurfaceLevel2(splat.splatData, params);
                const asset = scene.assetLoader.createGSplatAsset(newData, 'surface-l2.ply');
                const op = new SurfaceRefineOp(splat, asset, undoAsset);
                allOps.push(op);
            }

            if (allOps.length === 1) {
                await editHistory.add(allOps[0]);
            } else {
                await editHistory.add(new MultiOp(allOps));
            }
            scene.forceRender = true;
            events.fire('surfaceRefine.applied');
        } catch (err) {
            console.error('[surfaceRefine.level2] ERROR:', err);
            const stackLines = (err as any)?.stack?.split('\n').slice(0, 6).join('\n') ?? '';
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('panel.surface-refine.level2'),
                message: `'${(err as any)?.message ?? err}'\n\n${stackLines}`
            });
        } finally {
            events.fire('stopSpinner');
        }
    });
};


// register for editor and scene events
const registerEditorEvents = (events: Events, editHistory: EditHistory, scene: Scene) => {
    const vec = new Vec3();
    const vec2 = new Vec3();
    const vec4 = new Vec4();
    const mat = new Mat4();
    const SH_C0 = 0.28209479177387814;

    const decodeColorChannel = (value: number) => {
        return Math.min(1, Math.max(0, 0.5 + value * SH_C0));
    };

    // get the list of selected splats (supports multi-select via Ctrl+Click in scene panel)
    const selectedSplats = () => {
        return (events.invoke('selection.all') as Splat[]) ?? [];
    };

    let lastExportCursor = 0;

    // add unsaved changes warning message.
    window.addEventListener('beforeunload', (e) => {
        if (!events.invoke('scene.dirty')) {
            // if the undo cursor matches last export, then we have no unsaved changes
            return undefined;
        }

        const msg = 'You have unsaved changes. Are you sure you want to leave?';
        e.returnValue = msg;
        return msg;
    });

    // Expose hooks so the Electron main process can show a native
    // "unsaved changes" confirmation when the window close button (X) is clicked.
    // __splatroomIsDirty: returns whether there are unsaved changes.
    // __splatroomRequestSave: saves the document and resolves to whether the
    //   save actually completed (false if the user cancelled the save dialog).
    (window as any).__splatroomIsDirty = () => !!events.invoke('scene.dirty');
    (window as any).__splatroomRequestSave = async () => {
        await events.invoke('doc.save');
        return !events.invoke('scene.dirty');
    };

    events.function('targetSize', () => {
        return scene.targetSize;
    });

    events.on('scene.clear', () => {
        scene.clear();
        editHistory.clear();
        lastExportCursor = 0;
    });

    // When a splat is removed from the scene, remove all edit operations that reference it
    events.on('scene.elementRemoved', (element: Element) => {
        if (element.type === ElementType.splat) {
            // Skip while an undo/redo is executing: AddSplatOp.undo removes the
            // duplicated/separated layer, and purging its op here would kill
            // redo and leak the layer's GPU resources.
            if (!editHistory.isUndoingRedoing()) {
                editHistory.removeForSplat(element as Splat);
            }
        }
    });

    // 导入后自动取景的收紧系数（2026-10-14 用户拍板：密集区半径 ×0.5）。
    //
    // 旧行为：`camera.focus()` 无参版把相机放到距离焦点 framingRadius() 处
    // （1%~99% 裁剪包围盒半对角线，camera.ts:1035 的注释就叫它"密集区半径"）。
    // 2026-10-13 结案（docs/色调偏暗结案-取景差异而非管线-2026-10-14.md）：大场景里
    // 这个距离给到全景（实测 10.47），黑背景占比大 ⇒ 观感"偏暗"；SuperSplat 导入后
    // 相机不动、观感是近景。折中：距离 ×0.5，模型更满屏、更贴 SS 观感。
    //
    // 下限钳制：不小于 concentrationRadius(0.6)——多物体场景里密度重心可能落在展品
    // 之间，盲取 ×0.5 会把相机扎进几何体（实测 conc60×0.5=1.66 时相机几乎贴在陶罐
    // 表面，画面不可用；钳制后落在 3.33，仍在核心区外）。
    //
    // 逃生门（均可逆，便于对比截图/回退）：
    //   window.__SPLATROOM_AUTOFRAME_TIGHT__ = false → 完全旧行为（framingRadius ×1）
    //   window.__SPLATROOM_AUTOFRAME_SCALE__ = 0.35  → 自定系数
    //   URL ?autoframe=off / ?autoframe=0.35          → 同上，URL 级逃生门
    const AUTO_FRAME_SCALE = 0.5;
    const autoFrameOnImport = (scene: Scene) => {
        const g = globalThis as any;
        const urlScale = new URL(location.href).searchParams.get('autoframe');
        const off = g.__SPLATROOM_AUTOFRAME_TIGHT__ === false || urlScale === 'off';
        const fromUrl = parseFloat(urlScale ?? '');
        const scale = Number.isFinite(g.__SPLATROOM_AUTOFRAME_SCALE__) ?
            g.__SPLATROOM_AUTOFRAME_SCALE__ :
            (Number.isFinite(fromUrl) ? fromUrl : AUTO_FRAME_SCALE);

        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        const splat = splats[0];
        const framing = splat ? splat.framingRadius?.() : null;
        const fp = splat ? splat.focalPoint?.() : null;
        if (off || !splat || !Number.isFinite(framing) || framing <= 0 || !fp) {
            scene.camera.focus();   // 旧行为兜底
            return;
        }

        let dist = framing * scale;
        const conc = splat.concentrationRadius?.(0.6);
        if (Number.isFinite(conc) && conc > 0) {
            dist = Math.max(dist, Math.min(conc, framing));
        }
        // focus() 无参版在 !options 分支里会 setAzimElev(0,-15)（camera.ts:1064），
        // 带 options 的 focus 不做这件事，这里补上，保持导入视角与旧版一致。
        scene.camera.focus({ focalPoint: fp, radius: dist, speed: 0 });
        scene.camera.setAzimElev(0, -15, 0);
    };

    // When a splat is first added, focus the camera on its dense region.
    // Skip if there were already other splats in the scene (undo/redo, merge).
    events.on('scene.elementAdded', (element: Element) => {
        if (element.type === ElementType.splat) {
            // 特效状态复位（2026-10-02 实测的"模型一直发暗/几乎看不见"根因）：
            // `currentEffect.fade` 是模块级单例、全仓没有别的复位点，一旦上一次粒子特效停在
            // 淡出末尾（fade = 0），**之后载入的每个模型都会一直乘 0 的 alpha**，UI 里救不回来。
            // 实测（`_tmp/probe-effect-fade.cjs`）：基线 litPct 94.64% → 特效停在末尾 33.76%
            // → **再导入一个模型仍 33.76%**（fade 恒为 0）→ 手动复位 94.88%。
            // ⚠️ 必须放在**每一次**新增 splat 上（不能只在首个模型那条分支里）：第二次导入时
            // 场景里已经有元素，`splatCount <= 1` 不成立，复位就被跳过了（第一版就踩了这个）。
            // 主线侧同一份状态落在材质的 `uEffectFade` 上，`setScatterProgress(0)` 两边都写。
            (element as Splat).setScatterProgress?.(0);
            resetUnifiedEffect(scene);

            const splatCount = scene.getElementsByType(ElementType.splat).length;
            if (splatCount <= 1) {
                // 2026-10-14 收紧自动取景（×0.5，带 conc60 下限钳制），见上方 autoFrameOnImport
                autoFrameOnImport(scene);
                // 打开模型默认中心模式：重置为 centers 视觉模式并关闭
                // 中心点/环绕叠加（显示模型本体，而非高斯边界/环），
                // 避免持久化的 rings/overlay 偏好影响默认呈现。
                setCameraMode('centers');
                events.fire('camera.setOverlay', false);

                // Adaptive default fly speed: scale with the scene size so the
                // fly camera crosses the scene in ~5 seconds, regardless of
                // whether the model is a 10-unit trinket or a 2000-unit scan.
                // (Fly speed is still user-adjustable afterwards; this only
                // sets the sensible initial value for the newly loaded scene.)
                const bound = scene.bound;
                if (bound && bound.halfExtents.length() > 0) {
                    const diag = bound.halfExtents.length() * 2;
                    const speed = Math.max(0.5, Math.min(30, diag / 5));
                    setFlySpeed(speed);
                }
            }
        }
    });

    events.function('scene.dirty', () => {
        return editHistory.cursor !== lastExportCursor;
    });

    events.on('doc.saved', () => {
        lastExportCursor = editHistory.cursor;
    });

    // force render on some events

    [
        'camera.mode', 'camera.overlay', 'camera.splatSize', 'view.outlineSelection',
        'view.selectionColor', 'view.markersOnly', 'view.ringSize', 'view.ringsUseGaussianColor',
        'view.centersUseGaussianColor', 'view.bands', 'camera.bound', 'camera.boundDimensions', 'camera.showPoses',
        'camera.showInfo', 'selection.changed', 'tool.coordSpace', 'cropBox.changed'
    ].forEach((eventName) => {
        events.on(eventName, () => {
            scene.forceRender = true;
        });
    });

    // grid.visible

    const setGridVisible = (visible: boolean) => {
        if (visible !== scene.grid.visible) {
            scene.grid.visible = visible;
            events.fire('grid.visible', visible);
        }
    };

    events.function('grid.visible', () => {
        return scene.grid.visible;
    });

    events.on('grid.setVisible', (visible: boolean) => {
        setGridVisible(visible);
    });

    events.on('grid.toggleVisible', () => {
        setGridVisible(!scene.grid.visible);
    });

    setGridVisible(scene.config.show.grid);

    // grid.plane

    const setGridPlane = (plane: GridPlane) => {
        if (plane !== scene.grid.plane) {
            scene.grid.plane = plane;
            events.fire('grid.plane', plane);
        }
    };

    events.function('grid.plane', () => {
        return scene.grid.plane;
    });

    events.on('grid.setPlane', (plane: GridPlane) => {
        setGridPlane(plane);
    });

    // camera.fovDolly

    let fovDolly = false;

    const setFovDolly = (value: boolean) => {
        if (value !== fovDolly) {
            fovDolly = value;
            events.fire('camera.fovDolly', fovDolly);
        }
    };

    events.function('camera.fovDolly', () => {
        return fovDolly;
    });

    events.on('camera.setFovDolly', (value: boolean) => {
        setFovDolly(value);
    });

    // camera.fov

    const setCameraFov = (fov: number) => {
        const { camera } = scene;
        if (fov !== camera.fov) {
            const oldFovFactor = camera.fovFactor;
            camera.fov = fov;

            // by default a fov change acts like a lens zoom: scale distance so
            // the camera's world-space offset from the focal point (distance *
            // sceneRadius / fovFactor) is unchanged. with auto-dolly enabled
            // the camera moves instead, preserving the subject's framing.
            if (!fovDolly) {
                const { controls } = scene.config;
                const k = camera.fovFactor / oldFovFactor;
                const t = camera.distanceTween;
                for (const s of [t.value, t.source, t.target]) {
                    s.distance = Math.max(controls.minZoom, Math.min(controls.maxZoom, s.distance * k));
                }
            }

            events.fire('camera.fov', camera.fov);
        }
    };

    events.function('camera.fov', () => {
        return scene.camera.fov;
    });

    events.on('camera.setFov', (fov: number) => {
        setCameraFov(fov);
    });

    // camera.tonemapping

    events.function('camera.tonemapping', () => {
        return scene.camera.tonemapping;
    });

    events.on('camera.setTonemapping', (value: string) => {
        scene.camera.tonemapping = value;
    });

    // camera.bound

    let bound = scene.config.show.bound;

    const setBoundVisible = (visible: boolean) => {
        if (visible !== bound) {
            bound = visible;
            events.fire('camera.bound', bound);
        }
    };

    events.function('camera.bound', () => {
        return bound;
    });

    events.on('camera.setBound', (value: boolean) => {
        setBoundVisible(value);
    });

    events.on('camera.toggleBound', () => {
        setBoundVisible(!events.invoke('camera.bound'));
    });

    // camera.boundDimensions

    let boundDimensions = scene.config.show.boundDimensions;

    const setBoundDimensionsVisible = (visible: boolean) => {
        if (visible !== boundDimensions) {
            boundDimensions = visible;
            events.fire('camera.boundDimensions', boundDimensions);
        }
    };

    events.function('camera.boundDimensions', () => {
        return boundDimensions;
    });

    events.on('camera.setBoundDimensions', (value: boolean) => {
        setBoundDimensionsVisible(value);
    });

    events.on('camera.toggleBoundDimensions', () => {
        setBoundDimensionsVisible(!events.invoke('camera.boundDimensions'));
    });

    // camera.showPoses

    let showPoses = scene.config.show.cameraPoses;

    const setShowPoses = (visible: boolean) => {
        if (visible !== showPoses) {
            showPoses = visible;
            events.fire('camera.showPoses', showPoses);
        }
    };

    events.function('camera.showPoses', () => {
        return showPoses;
    });

    events.on('camera.setShowPoses', (value: boolean) => {
        setShowPoses(value);
    });

    events.on('camera.toggleShowPoses', () => {
        setShowPoses(!events.invoke('camera.showPoses'));
    });

    // camera.showInfo

    let showInfo = scene.config.show.cameraInfo;

    const setShowInfo = (visible: boolean) => {
        if (visible !== showInfo) {
            showInfo = visible;
            events.fire('camera.showInfo', showInfo);
        }
    };

    events.function('camera.showInfo', () => {
        return showInfo;
    });

    events.on('camera.setShowInfo', (value: boolean) => {
        setShowInfo(value);
    });

    events.on('camera.toggleShowInfo', () => {
        setShowInfo(!events.invoke('camera.showInfo'));
    });

    // camera.focus

    // 2026-10-09 用户要求（1）：右侧工具栏「框显所选」改成**把整个模型适配到整个屏幕**。
    //
    // 为什么需要自己算距离：`camera.focus({ radius })` 的语义是**把相机放到离焦点 radius 远**
    // （`focalRadius / sceneRadius * fovFactor` 与 onUpdate 的 `distance * sceneRadius / fovFactor`
    // 正好抵消，见 camera.ts:1001 / :291），并不是"把一个半径 radius 的球装进画面"。
    // 要后者所需距离是 `R / sin(半 fov)`，而且要按**较紧的那个轴**算 —— `camera.fov` 是较大轴的
    // fov（见 fovFactor 的注释），横屏下竖直方向更紧，只按 fov 算模型会从上下溢出。
    const fitDistanceForRadius = (radius: number, margin = 1.05) => {
        const cam = scene.camera;
        const view = cam.targetSize;
        const aspect = (view?.width > 0 && view?.height > 0) ? view.width / view.height : 1;
        const halfLarge = Math.max(cam.fov, 1e-4) * Math.PI / 180 * 0.5;
        const tanLarge = Math.tan(halfLarge);
        const tanTight = aspect >= 1 ? tanLarge / aspect : tanLarge * aspect;
        const halfTight = Math.atan(tanTight);
        const dist = radius / Math.max(Math.sin(halfTight), 1e-4) * margin;
        return Number.isFinite(dist) && dist > 0 ? dist : radius;
    };

    events.on('camera.focus', () => {
        // Exit Camera View Mode so focus takes effect on the viewport camera
        scene.camera.cameraViewMode = false;

        // 整个模型 = 所有 splat 世界包围盒的并集（`scene.bound` 就是它，见 Scene.bound）。
        const splats = scene.getElementsByType(ElementType.splat) as Splat[];
        if (splats.length === 0) {
            scene.camera.focus();
            return;
        }
        const bound = scene.bound;
        const radius = bound.halfExtents.length();
        scene.camera.focus({
            focalPoint: bound.center,
            radius: fitDistanceForRadius(radius > 0 ? radius : 1),
            speed: 1
        });
    });

    events.on('camera.reset', () => {
        const camera = scene.camera;

        // Exit Camera View Mode so reset takes effect on the viewport camera
        camera.cameraViewMode = false;

        if ((camera.controlMode === 'fly' || camera.controlMode === 'walk') && camera.flyEntryPose) {
            // Fly/walk mode: restore the snapshot captured when entering the mode
            const pose = camera.flyEntryPose;
            if (camera.controlMode === 'walk') camera.exitWalk();
            camera.setFocalPoint(pose.focalPoint, 1);
            camera.setAzimElev(pose.azim, pose.elev, 1);
            camera.setDistance(pose.distance, 1);
        } else {
            // Orbit mode (or no snapshot yet).
            // 2026-10-09 用户要求（2）：重置相机 = **缩放到"高斯点 60% 集中区域" + 正面 15°**。
            // 半径改用 `concentrationRadius(0.6)`（以密度重心为中心、装下 60% 点数的最小半径），
            // 它比 `framingRadius()`（1%~99% 裁剪包围盒半对角线）更贴"用户真正在看的那一坨"，
            // 也不会被薄墙 / 一端拖尾拉大。仰角仍是 -15°（calcForwardVec 的 y = sin(-elev) > 0
            // ⇒ 相机在焦点上方 15°、俯视模型），方位角 0 = 正面。
            const splats = scene.getElementsByType(ElementType.splat) as Splat[];
            const splat = splats[0];
            if (splat) {
                scene.camera.focus({
                    focalPoint: splat.focalPoint(),
                    radius: fitDistanceForRadius(splat.concentrationRadius(0.6)),
                    speed: 1
                });
                scene.camera.setAzimElev(0, -15, 1);
            } else {
                const { initialZoom } = scene.config.controls;
                camera.setFocalPoint(new Vec3(0, 0, 0), 1);
                camera.setAzimElev(0, 0, 1);
                camera.setDistance(initialZoom, 1);
            }
        }
    });

    // handle camera align events
    events.on('camera.align', (axis: string) => {
        scene.camera.cameraViewMode = false;
        switch (axis) {
            case 'px': scene.camera.setAzimElev(90, 0); break;
            case 'py': scene.camera.setAzimElev(0, -90); break;
            case 'pz': scene.camera.setAzimElev(0, 0); break;
            case 'nx': scene.camera.setAzimElev(270, 0); break;
            case 'ny': scene.camera.setAzimElev(0, 90); break;
            case 'nz': scene.camera.setAzimElev(180, 0); break;
        }

        // switch to ortho mode
        scene.camera.ortho = true;

        // 2026-10-09 用户要求（3）：正射轴视图**以当前视角为基准，不缩放模型**。
        // 这里原来还会 `focus({ radius: scene.bound.halfExtents.length() })` 重新取景，
        // 于是每点一次轴都要按**整个模型包围盒**重算距离 ⇒ 模型被缩掉（扫描件里 AABB 常被
        // 远处噪声点撑大十几倍，一点轴模型就成一个小点）。现在只改朝向 + 切正射：
        // 焦点、距离（以及由距离推出的 orthoHeight，见 camera.ts:921）全部保持不动。
        // 上面 scene.camera.ortho = true 已经会 fire 'camera.ortho'，各 gizmo 自己按新投影重算尺寸。
    });

    // returns true if the selected splat has selected gaussians
    events.function('selection.splats', () => {
        const splat = events.invoke('selection') as Splat;
        return splat?.numSelected > 0;
    });

    // check if the selected splat has any gaussians that are both selected AND deleted
    events.function('selection.hasDeletedSelected', () => {
        const splat = events.invoke('selection') as Splat;
        if (!splat) return false;
        const state = splat.splatData.getProp('state') as Uint8Array;
        for (let i = 0; i < state.length; i++) {
            if (state[i] === (State.selected | State.deleted)) return true;
        }
        return false;
    });

    // returns true if multiple splats are selected (for group operations)
    events.function('selection.hasMultiple', () => {
        const sel = events.invoke('selection.all') as Splat[];
        return sel.length > 1;
    });

    // returns true if any selected splat is already in a group
    events.function('group.hasActive', () => {
        const sel = events.invoke('selection.all') as Splat[];
        if (sel.length === 0) return false;
        for (const s of sel) {
            if (scene.groupManager.getForSplat(s)) return true;
        }
        return false;
    });

    // returns true if GroupRenderer is currently active (rendering a merged entity)
    events.function('groupRenderer.isActive', () => {
        return scene.groupRenderer.isActive;
    });

    // toggle group: create or remove group for selected splats
    events.on('scene.group.toggle', () => {
        const sel = events.invoke('selection.all') as Splat[];
        if (sel.length === 0) return;

        // check if these exact splats already form a group (for unbind)
        const exactGroup = scene.groupManager.getForSplats(sel);
        if (exactGroup) {
            scene.groupRenderer.setGroup(null);
            scene.groupManager.remove(exactGroup);
            scene.forceRender = true;
            return;
        }

        // if only one splat selected and it's part of a group, unbind that group
        if (sel.length === 1) {
            const singleGroup = scene.groupManager.getForSplat(sel[0]);
            if (singleGroup) {
                scene.groupRenderer.setGroup(null);
                scene.groupManager.remove(singleGroup);
                scene.forceRender = true;
                return;
            }
        }

        // need at least 2 splats to create a group
        if (sel.length < 2) return;

        // remove any splats that are already in other groups
        for (const s of sel) {
            scene.groupManager.removeSplatFromAll(s);
        }
        scene.groupRenderer.setGroup(null); // clear old group first
        const newGroup = scene.groupManager.create(sel);
        scene.groupRenderer.setGroup(newGroup);
        scene.forceRender = true;

        // Update camera focal point to group's joint center so orbit
        // rotates around the unified center, not individual splat centers.
        const fp = newGroup.focalPoint;
        const r = newGroup.radius;
        scene.camera.focus({
            focalPoint: fp,
            radius: r,
            speed: 1
        });
    });

    // when a group is removed by the manager (e.g. element removed), clean up renderer
    events.on('group.removed', () => {
        scene.groupRenderer.setGroup(null);
    });

    // merge selected splats into a single new model
    events.on('scene.group.merge', async () => {
        const sel = events.invoke('selection.all') as Splat[];
        if (sel.length < 2) return;

        // 0. Unbind any active group that contains these splats first.
        // The merged entity replaces the group; leaving stale group state
        // would cause rendering/selection issues.
        const existingGroup = scene.groupManager.getForSplats(sel);
        if (existingGroup) {
            scene.groupRenderer.setGroup(null);
            scene.groupManager.remove(existingGroup);
        } else {
            // Also check each splat individually for partial group membership
            for (const s of sel) {
                const g = scene.groupManager.getForSplat(s);
                if (g) {
                    scene.groupRenderer.setGroup(null);
                    scene.groupManager.remove(g);
                }
            }
        }

        events.fire('startSpinner');
        try {
            // 1. Build merged GSplatData with world-space positions from GroupRenderer
            const gsplatData = scene.groupRenderer.buildMergedGSplatData(sel);

            // 2. Create a new Splat from the merged data
            const asset = scene.assetLoader.createGSplatAsset(gsplatData, 'merged.ply');
            const newSplat = new Splat(asset, new Quat());

            // Transform is identity —positions are already in world space
            newSplat.entity.setLocalPosition(0, 0, 0);
            newSplat.entity.setLocalRotation(0, 0, 0, 1);
            newSplat.entity.setLocalScale(1, 1, 1);

            // 3. Add new splat to scene
            await scene.add(newSplat);

            // 4. Hide the original splats
            for (const s of sel) {
                s.visible = false;
            }

            // 5. Select the new merged splat
            events.fire('selection.set', newSplat);

            // 6. Focus camera on the merged model
            const bound = newSplat.worldBound;
            if (bound) {
                const center = bound.center.clone();
                const radius = bound.halfExtents.length();
                scene.camera.focus({ focalPoint: center, radius, speed: 1 });
            }
        } finally {
            events.fire('stopSpinner');
        }
    });

    events.on('select.all', () => {
        selectedSplats().forEach((splat) => {
            events.fire('edit.add', new SelectAllOp(splat));
        });
    });

    events.on('select.none', () => {
        selectedSplats().forEach((splat) => {
            events.fire('edit.add', new SelectNoneOp(splat));
        });
    });

    events.on('select.invert', () => {
        selectedSplats().forEach((splat) => {
            events.fire('edit.add', new SelectInvertOp(splat));
        });
    });

    // Esc —— **两级语义**（2026-10-09 用户要求，见 shortcut-manager.ts 的 'tool.deactivate' 绑定）：
    //   ① 有工具在用（框选/套索/画笔/填充/吸管/球刷/球/盒/移动/旋转/缩放/测量/定向…）
    //      → 先**停用工具**（选区保持不动，方便连续操作后再取消）；
    //   ② 没有工具在用 → **取消选中**。
    // 也就是说：工具开着时按第一次收工具、第二次才清选区；本来没工具时一次就清掉。
    //
    // 为什么是独立事件 `escape` 而不是挂到 `tool.deactivate` 上：那个事件是**代码里**
    // "收起当前工具"的语义，被 color-panel / settings-panel / surface-panel /
    // measure-tool / orient-tool 直接 fire；挂上去会让这些面板一关闭就清掉用户选区。
    //
    // 另有若干 Esc 消费者（弹窗/对话框/取色模式/退出浏览模式/右键菜单）—— 它们
    // 要么让焦点离开 `document.body`（Shortcuts 会对非 body 目标整体早退），
    // 要么在捕获阶段就把事件吃掉（右键菜单，见 context-menu.ts），所以不会误触发这里。
    events.on('escape', () => {
        if (events.invoke('tool.active')) {
            events.fire('tool.deactivate');
            return;
        }
        events.fire('select.none');
    });

    events.on('select.mask', (op: 'add'|'remove'|'set'|'intersect', mask: Uint8Array | Uint32Array) => {
        selectedSplats().forEach((splat) => {
            events.fire('edit.add', new SelectOp(splat, op, mask));
        });
    });

    // ---- selection helpers -------------------------------------------------
    // GPU intersect + fire + release inside one queued task so the gpu readback
    // is ordered relative to other queued history ops (rapid drag + undo,
    // drag-while-camera-settling, etc). Used by the 3D shapes (sphere / box) and
    // the sphere brush; the screen-space tools run on the CPU range pass below.
    const runSelectIntersect = (splat: Splat, op: 'add'|'remove'|'set'|'intersect', options: any) => {
        return scene.commandQueue.enqueue(async () => {
            const data = await scene.dataProcessor.intersect(options, splat);
            // SelectOp 只存 `data` 的引用、在 do() 的 captureRanges() 里才读取
            // （op 经 CommandQueue 排队异步执行），所以这里必须拷贝一份交给 SelectOp
            // 自持，池缓冲才能立刻还回；否则下一次同尺寸 intersect 会复用并覆写它，
            // 导致选中"另一次手势"的行。
            events.fire('edit.add', new SelectOp(splat, op, data.slice()));
            scene.dataProcessor.releaseMask(data);
        });
    };

    // transform maps the unit sphere (diameter 1) to world space
    events.on('select.bySphere', async (op: 'add'|'remove'|'set'|'intersect', transform: Mat4) => {
        for (const splat of selectedSplats()) {
            await runSelectIntersect(splat, op, {
                sphere: { transform }
            });
        }
    });

    // transform maps the unit cube (side 1) to world space
    events.on('select.byBox', async (op: 'add'|'remove'|'set'|'intersect', transform: Mat4) => {
        for (const splat of selectedSplats()) {
            await runSelectIntersect(splat, op, {
                box: { transform }
            });
        }
    });

    // ---- sphere brush (V3): depth-aligned 3D paint -------------------------
    // The stroke is sampled into a world-space path: every sample is depth
    // picked in ONE batched pass (camera.intersectMany), its radius is matched
    // to the on-screen brush size at that depth, and a depth discontinuity
    // starts a new subpath (negative radius). The whole path then runs through a
    // single GPU intersect dispatch per splat (capsule test), so a stroke costs
    // one history entry and one readback instead of one per sample.
    events.function('select.bySphereBrush', async (
        op: 'add'|'remove'|'set'|'intersect',
        points: { x: number, y: number, radius: number }[],
        canvas: HTMLCanvasElement,
        thicknessPx = 0
    ) => {
        const splats = selectedSplats();
        if (!splats.length || !points.length) return;

        // snapshot the gesture frame: the stroke canvas may be repainted by a
        // later tool and the camera can move before the queued work runs
        const mask = new Texture(scene.graphicsDevice);
        mask.setSource(canvas);

        const camera = scene.camera;
        const pose = {
            position: camera.mainCamera.getPosition().clone(),
            rotation: camera.mainCamera.getRotation().clone(),
            orthoHeight: camera.camera.orthoHeight,
            near: camera.near,
            far: camera.far
        };
        const pixelScale = camera.worldSizePerPixel(1);
        const ortho = camera.ortho;

        // Brush thickness (the panel's 厚度 slider) arrives in the same unit as the
        // brush radius - css pixels at the stroke's depth - and becomes a world-space
        // slab depth once the stroke's depths are known. The view direction is the
        // stroke's own view axis, so "深度" always means "behind the surface the
        // stroke touched".
        const viewDirVec = pose.rotation.transformVector(Vec3.FORWARD, new Vec3());
        const viewDir = [viewDirVec.x, viewDirVec.y, viewDirVec.z];

        // A brush stroke is usually quick, but the spinner overlay covers the whole
        // viewport and swallows pointer events, so a fast click used to dim the app
        // for no reason (reported as "click, wait a second"): it is only shown once
        // the stroke has actually been running for a moment.
        let spinnerShown = false;
        const spinnerTimer = setTimeout(() => {
            spinnerShown = true;
            events.fire('startSpinner');
        }, 200);
        try {
            // one queued operation reserves the stroke's place in history now
            // and runs the depth picking and the intersect against the same
            // scene state; enqueueing only after the readbacks would let a
            // queued delete/undo apply in between
            await scene.commandQueue.enqueue(async () => {
                const hits = await camera.intersectMany(points, splats, pose);

                const path: number[] = [];
                let previous: { position: Vec3, radius: number } | null = null;
                let depthSum = 0;
                let depthCount = 0;

                for (let i = 0; i < points.length; ++i) {
                    const hit = hits[i];
                    if (!hit) {
                        // the stroke left the surface: the next hit starts a
                        // new subpath so the brush never spans the gap
                        previous = null;
                        continue;
                    }

                    const radius = points[i].radius * pixelScale * (ortho ? 1 : hit.depth);
                    const startsPath = !previous || previous.position.distance(hit.position) > Math.max(previous.radius, radius) * 2;
                    path.push(hit.position.x, hit.position.y, hit.position.z, startsPath ? -radius : radius);
                    previous = { position: hit.position, radius };
                    depthSum += ortho ? 1 : hit.depth;
                    depthCount++;
                }

                if (!path.length) {
                    return;
                }

                // css pixels -> world units at the stroke's own depth, so the slab
                // stays the same thickness on screen as the user zooms
                const meanDepth = depthCount > 0 ? depthSum / depthCount : 1;
                const brushThickness = thicknessPx > 0 ? thicknessPx * pixelScale * meanDepth : 0;

                const pathPoints = new Float32Array(path);
                for (const splat of splats) {
                    const data = await scene.dataProcessor.intersect({
                        sphereBrush: {
                            points: pathPoints,
                            mask,
                            thickness: brushThickness,
                            viewDir
                        }
                    }, splat);
                    // SelectOp 在 do() 时才读取 `data`，这里拷贝一份自持，池缓冲立刻还回。
                    events.fire('edit.add', new SelectOp(splat, op, data.slice()));
                    scene.dataProcessor.releaseMask(data);
                }
            });
        } finally {
            clearTimeout(spinnerTimer);
            if (spinnerShown) {
                events.fire('stopSpinner');
            }
            mask.destroy();
        }
    });

    // ---- screen selection: 2D region × depth range (V3, 选区深度) ----------
    // Every screen-space gesture (rect / lasso / polygon / 2D brush / click) runs
    // two layers: a base pick chosen by SuperSplat's Centers/Rings mode and the
    // independent X-Ray switch (center points vs footprint; through all depths vs
    // visible surface), then SplatRoom's 3-axis selection boundary controls
    // (depth range plus left/right/top/bottom windows) as an extra narrowing pass.
    // The boundary windows default to no-ops, so the base SuperSplat pick is kept.
    //
    // The gesture is remembered so the three range controls can re-cut it live: select from
    // the front, orbit to the side, drag the handles and the box shrinks along the
    // *gesture's* axes (it does not drift when the camera moves). Any other history op
    // drops it.

    type RangeEntry = {
        splat: Splat;
        op: SelectRangeOp;
        // camera pose captured with the gesture (viewProjection / viewDir / worldTransform…)
        view: SelectionRangeView;
        // the model's depth extent along that pose's view axis, used to re-derive the range
        extent: { min: number, max: number };
        // per-gaussian screen position + depth, captured in the gesture's own pass: a slider push then
        // only re-tests the windows instead of re-projecting 13M points (see RangeProjectionCache)
        cache: RangeProjectionCache | null;
        // where the gaussians actually are along that axis: the deep axis keeps the **hit-set depth
        // quantile table** (DepthTravel) that turns the slider travel into equal shares of the
        // selected mass, the two screen axes keep their compressed content edges (see tailFractions)
        tails: DepthTravel | null;
        // the same for 左右 / 上下: the gesture box's sparse margins get compressed too
        screenTails: { x: { near: number, far: number } | null, y: { near: number, far: number } | null } | null;
        // ring / footprint 模式的底稿：按中心点/足迹拾取出的集合（X-Ray 决定
        // 是穿透还是只看可见表面）。范围滑块只对它做额外收窄，不得覆盖底稿。
        ringPick: Uint8Array | null;
        // centers + X-Ray 关：可见表面的 id 掩码。范围变化时重算中心掩码再与它取交。
        visiblePick: Uint8Array | null;
        // footprint 模式下范围收窄的输出缓冲（惰性分配，避免每个手势常驻两份掩码）。
        rangePick: Uint8Array | null;
        // selection bits as they were before the gesture, locked rows excluded (that is
        // SelectOp's notion of valid): add / remove / intersect recombine off this
        preMask: Uint8Array;
        // 当前掩码的缓冲（255 = 命中）：**复用**同一块，推杆时只 fill(0) + 重写，
        // 13M 上每杆省一次 13MB 分配（O2）
        hit: Uint8Array;
        // 本算子接管的行（只增不减），见 SplatState.applySelectionMask
        managed: Uint8Array;
        opKind: 'add' | 'remove' | 'set' | 'intersect';
    };

    type RangeGesture = {
        region: SelectionRangeRegion;
        // the gesture's own box in device pixels: the 左右 / 上下 percentages are relative to it
        bounds: { x0: number, y0: number, x1: number, y1: number };
        entries: RangeEntry[];
    };

    let rangeGesture: RangeGesture | null = null;
    const rangeOps = new Set<SelectRangeOp>();

    // any other edit invalidates the remembered gesture: its post mask no longer describes
    // the selection. Undo/redo of the gesture's own op keeps it (moving a handle re-applies)
    events.on('edit.apply', (op: EditOp) => {
        if (rangeGesture && !rangeOps.has(op as SelectRangeOp)) {
            rangeGesture = null;
        }
    });

    const poseSnapshot = () => {
        const camera = scene.camera;
        const { width, height } = scene.targetSize;
        const viewProjection = new Mat4().mul2(camera.camera.projectionMatrix, camera.camera.viewMatrix);
        // view 矩阵单独留一份：雅可比法 2D 椭圆（splat-ellipse2d.ts）需要视空间轴，
        // 合并矩阵 viewProjection 的旋转部分不是 view 旋转，不能替代。
        const viewMatrix = new Mat4().copy(camera.camera.viewMatrix);
        const cameraPosition = camera.mainCamera.getPosition();
        const viewDir = camera.mainCamera.getRotation().transformVector(Vec3.FORWARD, new Vec3());
        return {
            viewProjection: viewProjection.data,
            viewMatrix: viewMatrix.data,
            proj00: camera.camera.projectionMatrix.data[0],
            cameraPosition: vec3Like(cameraPosition),
            viewDir: vec3Like(viewDir),
            width,
            height
        };
    };

    // the model's depth extent along the pose's view axis: the world bound is the cheap
    // path, a per-splat scan the fallback (the WebGPU bound readback returns zeros, see
    // splat.updateLocalBounds, and a degenerate extent would select nothing at all).
    // 这两步现在都在 analyzeEntry 里（包围盒那一步 O(1) 留在主线程，逐点扫描那一步交给 worker）。

    // O2: opKind 的枚举形式，给 SplatState 那趟写位循环用（免得内层循环里比字符串）
    const selectionOps: Record<'add' | 'remove' | 'set' | 'intersect', SelectionOp> = {
        set: SelectionOp.set,
        add: SelectionOp.add,
        remove: SelectionOp.remove,
        intersect: SelectionOp.intersect
    };

    // the core window (inner handles) in device pixels, spelled for SelectionRangeView: the
    // drawn shape only applies inside it, the band out to the outer handles is rectangular
    const coreScreenWindow = (
        bounds: { x0: number, y0: number, x1: number, y1: number },
        tails: RangeEntry['screenTails']
    ) => {
        const window = screenWindow(bounds, getScreenRange(), tails);
        return {
            coreMinX: window.minX,
            coreMaxX: window.maxX,
            coreMinY: window.minY,
            coreMaxY: window.maxY
        };
    };

    // one entry's view for the current three-axis range: the pose + model transform captured
    // with the gesture, plus the depth window and the two screen windows (outer = what is
    // selected, core = where the drawn shape still applies) derived from it
    const rangeView = (gesture: RangeGesture, entry: RangeEntry): SelectionRangeView => {
        const { near, far } = getDepthSelection();
        return {
            ...entry.view,
            ...rangeDistances(entry.extent.min, entry.extent.max, near, far, entry.tails),
            ...screenWindow(gesture.bounds, getScreenSelection(), entry.screenTails),
            ...coreScreenWindow(gesture.bounds, entry.screenTails),
            ...surfaceWindow(entry)
        };
    };

    // 环模式下"只选表面"现在走 **GPU id 拾取**（V2 的做法，见 runRangeSelection 里的注释），
    // 1% 薄壳那套近似被否掉了（用户实测"会选择过多"）。这个函数保留为空壳，等下次和 keepSurface
    // 一起删掉。
    const surfaceWindow = (entry: RangeEntry) => {
        return {};
    };

    // ---- 相位计时（量测用）：`window.__selPhases` 里留一份上一杆各阶段的毫秒数 ----
    // 只有 ~10 次 push，代价可以忽略；它是"主线程到底把时间花在哪"的唯一直接证据
    // （20M 上拆过一次：投影 + 缓存分配填充约 700ms、preMask / managed 各一趟 20M 循环）。
    const selPhase = (name: string, ms: number) => {
        const w = window as any;
        (w.__selPhases ??= []).push({ name, ms: +ms.toFixed(2) });
    };
    const selPhaseClear = () => {
        (window as any).__selPhases = [];
    };
    const phase = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
        const t = performance.now();
        const v = await fn();
        selPhase(name, performance.now() - t);
        return v;
    };

    /**
     * 一次手势的**第一步**：量三条轴的稀疏尾巴（`tails`），必要时量深度范围。
     *
     * 深度范围先用包围盒（`viewExtentFromBound`，O(1)）；包围盒退化时（WebGPU 的 bound 回读返回全零）
     * 才退化成逐点扫描 —— 20M 上那是几百毫秒，所以这一趟也交给 worker（它有 x/y/z）。
     * worker 不可用/出错时原样退回主线程，结果完全一致。
     */
    const analyzeEntry = async (
        splat: Splat,
        spec: SelectionRegionSpec,
        region: SelectionRangeRegion,
        pose: ReturnType<typeof poseSnapshot>,
        state: Uint8Array,
        bounds: { x0: number, y0: number, x1: number, y1: number }
    ) => {
        const boundExtent = viewExtentFromBound(splat.worldBound, pose.cameraPosition, pose.viewDir);
        const slot = await phase('resolveSlot', () => prepareSlot(splat));
        if (slot !== null) {
            const w = await phase('worker.begin', () => workerAnalyze(
                slot,
                spec,
                state,
                { ...pose, worldTransform: splat.worldTransform.data },
                bounds,
                boundExtent
            ));
            if (w) {
                return {
                    extent: w.extent,
                    depthTails: w.tails.depth,
                    screenTails: { x: w.tails.x, y: w.tails.y }
                };
            }
        }
        // 回退：主线程（原样保留的旧路径，与改动前逐字一致）
        const extent = await phase('extent', () => boundExtent ??
            viewExtentFromSplats(splat, splat.worldTransform.data, pose.cameraPosition, pose.viewDir) ??
            { min: 0, max: 1 });
        const analyzed = await phase('tailFractions', () => tailFractions(splat, { ...pose, worldTransform: splat.worldTransform.data }, extent, bounds, region));
        return { extent, depthTails: analyzed.depth, screenTails: { x: analyzed.x, y: analyzed.y } };
    };

    /**
     * 一次手势的**第二步**：全量投影 + 掩码 + 投影缓存（worker 侧顺带做掉 preMask / managed）。
     *
     * 这是这次改动最贵、也最关键的一趟：20M 上一次就是几百毫秒的主线程占用，现在整趟跑在 worker 上，
     * 主线程只做"收掩码 + 写状态位"。回退时是原来的主线程实现（同一份 core 循环）。
     */
    const entryMasks = async (
        splat: Splat,
        spec: SelectionRegionSpec,
        region: SelectionRangeRegion,
        view: SelectionRangeView,
        extent: { min: number, max: number },
        state: Uint8Array,
        numSplats: number
    ) => {
        const slot = await phase('resolveSlot2', () => prepareSlot(splat));
        if (slot !== null) {
            const r = await phase('worker.select', () => workerSelect(slot, spec, view, extent.min, extent.max));
            if (r) {
                // managed = preMask ∪ hit 已经在 worker 里合并好了（原来主线程上那趟 20M 循环）；
                // 手势开始选区的 IndexRanges（撤销用）不再在这里建 —— 见 SelectRangeOp.pre 的惰性派生
                return { preMask: r.preMask, hit: r.hit, managed: r.managed, cache: r.cache };
            }
        }
        // 回退：主线程（原样保留的旧路径）
        const preMask = await phase('preMask', () => {
            const m = new Uint8Array(numSplats);
            for (let i = 0; i < numSplats; i++) {
                if ((state[i] & State.selected) !== 0 && (state[i] & State.locked) === 0) {
                    m[i] = 255;
                }
            }
            return m;
        });
        const cache = await phase('createCache', () => createRangeCache(numSplats, extent.min, extent.max));
        const hit = new Uint8Array(numSplats);
        const managed = new Uint8Array(numSplats);
        await phase('selectRange', () => selectRange(splat, region, view, cache, hit, managed));
        await phase('managedMerge', () => {
            for (let i = 0; i < numSplats; i++) {
                if (preMask[i] !== 0) {
                    managed[i] = 1;
                }
            }
        });
        return { preMask, hit, managed, cache };
    };

    const noShapeRegion: SelectionRangeRegion = { contains: () => true };

    const depthRangeAtDefault = () => {
        const { near, far } = getDepthSelection();
        return near === 0 && far === 100;
    };

    const screenRangeAtDefault = () => {
        const core = getScreenRange();
        const outer = getScreenSelection();
        return core.left === 0 && core.right === 100 && core.top === 0 && core.bottom === 100 &&
            outer.left === 0 && outer.right === 100 && outer.top === 0 && outer.bottom === 100;
    };

    // Footprint (rings) gestures pick by ellipse/footprint, not by center. Range
    // sliders are an extra boundary control: at their defaults they must be a
    // no-op (otherwise the SuperSplat footprint semantics would be narrowed to
    // centers in the gesture box). Once the user touches a handle, the standard
    // depth/screen windows further intersect the picked set.
    const footprintRangeView = (gesture: RangeGesture, entry: RangeEntry) => {
        const screenDefault = screenRangeAtDefault();
        const view = rangeView(gesture, entry);
        if (screenDefault) {
            view.minX = -Infinity;
            view.maxX = Infinity;
            view.minY = -Infinity;
            view.maxY = Infinity;
            view.coreMinX = -Infinity;
            view.coreMaxX = Infinity;
            view.coreMinY = -Infinity;
            view.coreMaxY = Infinity;
        }
        if (depthRangeAtDefault()) {
            view.minDistance = -Infinity;
            view.maxDistance = Infinity;
        }
        return {
            view,
            region: screenDefault ? noShapeRegion : gesture.region
        };
    };

    // one entry's hit mask for the current range (O2: 直接产掩码，不再产 IndexRanges)。
    // `entry.hit` 是复用缓冲，`entry.managed` 是"被本算子接管的行"（只增不减）。
    const rangeMask = (gesture: RangeGesture, entry: RangeEntry): Uint8Array => {
        if (entry.ringPick) {
            // footprint 模式：底稿是拾取掩码；范围控制只做额外交集（外柄/深度）。
            const pick = entry.ringPick;
            const out = entry.rangePick ?? (entry.rangePick = new Uint8Array(pick.length));
            const { view, region } = footprintRangeView(gesture, entry);
            if (entry.cache) {
                selectRangeFromCache(entry.splat, region, view, entry.cache, out, entry.managed);
            } else {
                selectRange(entry.splat, region, view, null, out, entry.managed);
            }
            for (let i = 0; i < out.length; i++) {
                if (pick[i] === 0) {
                    out[i] = 0;
                }
            }
            return out;
        }
        if (entry.visiblePick) {
            // 中心模式 + X-Ray 关：重算中心掩码后再与可见表面 id 取交。
            const view = rangeView(gesture, entry);
            const mask = entry.cache ?
                selectRangeFromCache(entry.splat, gesture.region, view, entry.cache, entry.hit, entry.managed) :
                selectRange(entry.splat, gesture.region, view, null, entry.hit, entry.managed);
            const visible = entry.visiblePick;
            for (let i = 0; i < mask.length; i++) {
                if (visible[i] === 0) {
                    mask[i] = 0;
                }
            }
            return mask;
        }
        return entry.cache ?
            selectRangeFromCache(entry.splat, gesture.region, rangeView(gesture, entry), entry.cache, entry.hit, entry.managed) :
            selectRange(entry.splat, gesture.region, rangeView(gesture, entry), null, entry.hit, entry.managed);
    };

    // ---- 单击落空回退：A 档"最近中心" + B-lite 档"投影足迹覆盖"（2026-10-20/21）----
    //
    // 为什么需要：单击选择的判定是"高斯中心投影 ∈ 7×7 px 方框"（selection-core 的 'point'
    // 区域），完全不看投影椭圆。实测（docs/probes/probe-coverage-final.cjs，5M 毛发模型
    // splat_38000）：近景下 54.1% 的可见像素周围 7×7 内没有任何中心 —— 细丝结构在画面上
    // 由"中心稀疏、椭圆很大"的高斯画出，点上去必然 0 命中，用户看到的就是"点了没反应"。
    // 管线本身没有 bug（掩码/映射与渲染逐位一致），缺的是"框内没中心时怎么办"。
    //
    // 两档判定（同一趟扫描里各记一个最优，优先用更精确的 A 档）：
    //   A 档（center）：中心投影落进 POINT_PICK_FALLBACK_RADIUS 半径 —— 与 cpuPickNearest
    //          同语义（"点在什么上面，就该选前面那个"：最靠前优先，深度并列取更近）。
    //   B 档（cover）：点击落在该高斯的**投影足迹**内 —— 投影半径 = 2σ(最大轴) × focal /
    //          clip.w，与渲染器的 2σ 截断同源（core/splat-aabb.ts：scaleVal = 2 × exp(scale)，
    //          我们的数据 activated 恒 false）。近景实测死像素的最近中心在 34–318px 外，
    //          只有足迹判定接得住。α < PICK_ALPHA_MIN 的不参与 B 档 —— 避免"最前面的大而透的
    //          飘浮高斯"抢走点击（splat-pick.ts 头注记录过的陷阱）。
    // 只在解析掩码**整手为空**时触发 —— 正常命中路径一个字节都不变。
    const POINT_PICK_FALLBACK_RADIUS = 12;   // 设备像素；逃生门 __SPLATROOM_POINT_PICK_RADIUS__
    const PICK_ALPHA_MIN = 0.1;

    // 每高斯的世界空间足迹半径 = 2 × exp(max(scale))。按 scale_0 列身份缓存（换数据 → 新列
    // → 失效重算；与 selection-worker-client.prepareSlot 的 srcX 身份判定同款）。若未来数据
    // 被 activate（scale 原地改写、对象不变），用 activated 标志一并判脏。
    const maxScaleCache = new WeakMap<Float32Array, { activated: boolean, arr: Float32Array }>();
    const getMaxScales = (data: any): Float32Array | null => {
        const s0 = data.getProp('scale_0') as Float32Array | null;
        const s1 = data.getProp('scale_1') as Float32Array | null;
        const s2 = data.getProp('scale_2') as Float32Array | null;
        if (!s0 || !s1 || !s2) {
            return null;
        }
        const activated = data.activated === true;
        const cached = maxScaleCache.get(s0);
        if (cached && cached.activated === activated && cached.arr.length === data.numSplats) {
            return cached.arr;
        }
        const n = data.numSplats;
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const a = s0[i], b = s1[i], c = s2[i];
            const mx = a > b ? (a > c ? a : c) : (b > c ? b : c);
            out[i] = 2 * Math.exp(mx);
        }
        maxScaleCache.set(s0, { activated, arr: out });
        return out;
    };

    type PointFallbackHit = {
        id: number;
        tier: 'center' | 'cover';
        distPx: number;
        rPx: number;
    };

    const pointFallbackPick = (
        splat: Splat,
        view: SelectionRangeView,
        focalPx: number,
        near: number,
        point: { x: number, y: number }
    ): PointFallbackHit | null => {
        const data = splat.splatData;
        const xs = data.getProp('x') as Float32Array;
        const ys = data.getProp('y') as Float32Array;
        const zs = data.getProp('z') as Float32Array;
        const state = data.getProp('state') as Uint8Array | null;
        const opacity = data.getProp('opacity') as Float32Array | null;
        const numSplats = data.numSplats;
        const maxScales = getMaxScales(data);
        if (!xs || !ys || !zs || !numSplats || !maxScales) {
            return null;
        }
        const m = view.viewProjection;
        const w = view.worldTransform;
        const { width, height, cameraPosition, viewDir } = view;
        const minD = Math.min(view.minDistance, view.maxDistance);
        const maxD = Math.max(view.minDistance, view.maxDistance);
        const radiusEnv = (globalThis as any).__SPLATROOM_POINT_PICK_RADIUS__;
        const radius = Number.isFinite(radiusEnv) ? Math.max(0, radiusEnv) : POINT_PICK_FALLBACK_RADIUS;
        const rA2 = radius * radius;

        // A 档最优（中心近）与 B 档最优（足迹覆盖）各记一格；都取**最靠前**，深度并列（±1e-6）
        // 时取离点击更近的 —— 与 cpuPickNearest 的取舍规则一致。
        let bestA = -1;
        let bestADepth = Infinity;
        let bestADist2 = Infinity;
        let bestB = -1;
        let bestBDepth = Infinity;
        let bestBDistPx = 0;
        let bestBRPx = 0;

        for (let i = 0; i < numSplats; i++) {
            if (state && (state[i] & (State.deleted | State.locked)) !== 0) {
                continue;
            }
            const lx = xs[i], ly = ys[i], lz = zs[i];
            const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
            const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
            const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
            const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
            // near 裁剪：近于裁剪面的高斯被渲染器裁掉，且其投影半径会爆炸（误覆盖全屏）
            if (cw <= near) {
                continue;
            }
            const ndcX = (m[0] * px + m[4] * py + m[8] * pz + m[12]) / cw;
            const ndcY = (m[1] * px + m[5] * py + m[9] * pz + m[13]) / cw;
            if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1) {
                continue;
            }
            const sx = Math.floor((ndcX * 0.5 + 0.5) * width);
            const sy = Math.floor((1 - (ndcY * 0.5 + 0.5)) * height);
            const ddx = sx - point.x;
            const ddy = sy - point.y;
            const dist2 = ddx * ddx + ddy * ddy;
            const distance =
                (px - cameraPosition.x) * viewDir.x +
                (py - cameraPosition.y) * viewDir.y +
                (pz - cameraPosition.z) * viewDir.z;

            // A 档：中心在半径内
            if (dist2 <= rA2 && distance >= minD && distance <= maxD) {
                if (cw < bestADepth - 1e-6 || (Math.abs(cw - bestADepth) <= 1e-6 && dist2 < bestADist2)) {
                    bestA = i;
                    bestADepth = cw;
                    bestADist2 = dist2;
                }
            }

            // B 档：点击落在投影足迹内（2σ 最大轴），且 α 足够可见
            const rPx = maxScales[i] * focalPx / cw;
            const r2 = rPx * rPx;
            if (dist2 > r2) {
                continue;
            }
            if (distance < minD || distance > maxD) {
                continue;
            }
            if (opacity) {
                const o = opacity[i];
                const alpha = data.activated === true ? o : 1 / (1 + Math.exp(-o));
                if (alpha < PICK_ALPHA_MIN) {
                    continue;
                }
            }
            if (cw < bestBDepth) {
                bestB = i;
                bestBDepth = cw;
                bestBDistPx = Math.sqrt(dist2);
                bestBRPx = rPx;
            }
        }

        if (bestA >= 0) {
            return { id: bestA, tier: 'center', distPx: Math.sqrt(bestADist2), rPx: radius };
        }
        if (bestB >= 0) {
            return { id: bestB, tier: 'cover', distPx: bestBDistPx, rPx: bestBRPx };
        }
        return null;
    };

    // ---- 环模式单击：按"点击落在 2σ 投影椭圆内"精确选中（V2 语义，2026-10-21）----
    //
    // 为什么需要：环模式把每个高斯画成**边界环**（环就画在 2σ 等值面上，见 unified-shaders
    // srRingUV），目的就是"看得见边界、碰到边界就选中"。但单击原来走的 id 拾取（每像素只有
    // 一个最前 id）—— 只有点在**中心**附近才选得中，点在环内其它位置没反应（用户 2026-10-21 录屏报）。
    // 这里做真正的射线-椭球判定：把点击射线变换进高斯局部空间（旋转取共轭、按 σ 归一），
    // 解 |o + t·d|² = 4（2σ 等值面，与渲染器的 2σ 截断同源）。
    //
    // 2026-10-22（第二次修正）：**不能用"前表面 id 集合"限制候选** —— id 拾取是每像素/每中心只记
    // 一个 id，近处那些**又大又近**的高斯中心往往离点击点很远，根本不在那个集合里，于是
    // "点它环内任何位置都选不中，只有点环边（擦到它自己的 2σ）才行"（用户实测）。
    //
    // 2026-10-22（第三次修正，本轮）：用户给了三条硬规则 ——
    //   ① 近处的永远先被选中，只选中离相机最近的；
    //   ② 高斯环范围内任一点单击都可以被选中；
    //   ③ 可以多选，多选时由近及远依次被选中。
    // 旧实现违反 ①：擦边档（rim）是"取足迹最贴近的"，**完全不看深度** —— 于是远处一个更居中的
    // 高斯会抢走点击（用户截图：点上面那条环，选中的却是下面很远的一个）。而且 rim 的"贴近度"
    // 用的是**圆形**半径（2σ 最大轴），对又扁又长的背景巨高斯等于把一大片区域都算作"擦到环带"
    // ⇒ 点击被它整片吞掉。现在：
    //   · 严格命中（射线穿过 2σ 椭球）→ 全部收集，**按 t 由近及远排序**；
    //   · 擦边档改成**椭圆精确贴近度**（最近点归一化半径 / 2σ，容差 1.15）→ 只吃真正落在环
    //     带上的点击，且同样按深度排序；
    //   · 返回整个有序列表，调用方取第一个（最近）或按加选语义顺延 —— 于是规则 ①②③ 同时成立。
    type EllipsePickTier = 'ellipse';
    // `depth` = 高斯**中心**的 clip.w；`t` = 射线进入 2σ 等值面的距离（诊断/日志用）。
    // ⚠️ 排序必须用 `depth`，**不能用 t** —— 见下面第 2026-10-23 条。
    type EllipseHit = { id: number, t: number, depth: number, tier: EllipsePickTier, ratio: number };

    // 返回**由近及远**的候选列表（不是单个）：规则 ① 要"最近的先选中"，规则 ③ 要"多选时由近及远
    // 依次选中"，所以必须把这条射线上的命中都带出来，交调用方按 opKind 决定取几个。
    const ellipsePickAll = (
        splat: Splat,
        view: SelectionRangeView,
        focalPx: number,
        near: number,
        click: { x: number, y: number }
    ): EllipseHit[] => {
        const data = splat.splatData as any;
        const xs = data.getProp('x') as Float32Array;
        const ys = data.getProp('y') as Float32Array;
        const zs = data.getProp('z') as Float32Array;
        const state = data.getProp('state') as Uint8Array | null;
        const r0 = data.getProp('rot_0') as Float32Array;
        const r1 = data.getProp('rot_1') as Float32Array;
        const r2 = data.getProp('rot_2') as Float32Array;
        const r3 = data.getProp('rot_3') as Float32Array;
        const s0 = data.getProp('scale_0') as Float32Array;
        const s1 = data.getProp('scale_1') as Float32Array;
        const s2 = data.getProp('scale_2') as Float32Array;
        // ⚠️ opacity 列是 **pre-sigmoid logit**：minContribution 剔除（渲染不画 ⇒ 拾取不认）需要它
        const op = data.getProp('opacity') as Float32Array | null;
        const maxScales = getMaxScales(data);
        const numSplats = data.numSplats;
        if (!xs || !ys || !zs || !maxScales) {
            return [];
        }
        const hasCovariance = !!(r0 && r1 && r2 && r3 && s0 && s1 && s2);

        const m = view.viewProjection;
        const w = view.worldTransform;
        // modelView = view × world（列主序）：引擎渲染高斯用的就是它（gsplat uniform.viewMatrix），
        // 椭圆判定必须同源 —— ⚠️ 2026-10-25（用户真实模型绕 X 转 90° 后"空白框选选中远处高斯"）：
        // 之前直接传世界系 viewMatrix，**实体旋转被完全忽略**，细长雾高斯的椭圆朝向/形状全错。
        const mv = new Array(16).fill(0);
        for (let c2 = 0; c2 < 4; c2++) {
            for (let r = 0; r < 4; r++) {
                let acc = 0;
                for (let k = 0; k < 4; k++) {
                    acc += view.viewMatrix[k * 4 + r] * w[c2 * 4 + k];
                }
                mv[c2 * 4 + r] = acc;
            }
        }

        // 命中 = 点击点落在 2σ 投影椭圆内（nrm ≤ 1），**不分核心/环线/中间透明区**（2026-10-25
        // 用户明确："只要在最近的高斯环的边界内点击，就选中它，不穿透"）。"最近" = 中心深度最前
        // （= 渲染 id pass 的逐像素前表面），所以下面统一收集命中、按深度升序取最前即可。
        // 环外（nrm > 1）一律不选。
        const hits: EllipseHit[] = [];   // 点击点落在 2σ 投影椭圆内的全部命中（nrm ≤ 1）
        const PRE_LIMIT = 1.5;   // 2σ 最大轴圆 × 1.5 > 2√2σ（√2≈1.414），保证预筛不漏判定椭圆

        // 视口尺寸（来自 view；探针与编辑态都走这里）
        const W = view.width;
        const H = view.height;
        const cw0 = [0, 0];
        // ===== 前表面深度口径（2026-10-26 用户要求："只选取最靠近摄像机的高斯，被遮挡的不选"）=====
        // 排序键从"高斯中心深度"改成"**该像素处的前表面深度**"（射线 × 2σ 椭球面求交）：
        // 眼睛看到的是最前面的表面，不是中心。对沿视线延伸的大高斯（雾、斜向地面），
        // 中心深度与前表面深度能差很远 —— 用中心深度排就会出现"点上面选中下面"。
        // 命中判定仍用 2D 投影椭圆（splat-ellipse2d.ts），这里只负责深度口径。
        const wInv = new Float64Array(9);
        // ⚠️ worldTransform 是**列主序**（data[c*4+r] = M[r][c]）⇒ 左上 3×3 按**行主序**取出：
        //    第 r 行 = (data[r], data[4+r], data[8+r])。直接取 data[0..8] 会把行/列搞反，
        //    实体带缩放时逆矩阵就错了（前表面深度算错 ⇒ 选错层）。
        if (!invert3x3([w[0], w[4], w[8], w[1], w[5], w[9], w[2], w[6], w[10]], wInv)) {
            wInv.set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
        }
        const rayDir = new Float64Array(3);
        pixelRayDirection(view.viewMatrix, view.proj00, W, H, click.x, click.y, rayDir);
        const dzRate = viewDepthRate(view.viewMatrix, rayDir[0], rayDir[1], rayDir[2]);
        const camX = view.cameraPosition.x;
        const camY = view.cameraPosition.y;
        const camZ = view.cameraPosition.z;
        // 世界点 → 屏幕像素（用 view 的合并矩阵 m，口径与渲染一致）
        const proj2d = (px: number, py: number, pz: number, out: number[]) => {
            const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
            if (!(cw > near)) {
                return false;
            }
            out[0] = ((m[0] * px + m[4] * py + m[8] * pz + m[12]) / cw * 0.5 + 0.5) * W;
            out[1] = (1 - ((m[1] * px + m[5] * py + m[9] * pz + m[13]) / cw * 0.5 + 0.5)) * H;
            return true;
        };

        for (let i = 0; i < numSplats; i++) {
            if (state && (state[i] & (State.deleted | State.locked)) !== 0) {
                continue;
            }
            const lx = xs[i], ly = ys[i], lz = zs[i];
            const px = w[0] * lx + w[4] * ly + w[8] * lz + w[12];
            const py = w[1] * lx + w[5] * ly + w[9] * lz + w[13];
            const pz = w[2] * lx + w[6] * ly + w[10] * lz + w[14];
            const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
            // ⚠️ 2026-10-24（用户录屏"框塔 0 选中"的同源排查）：cw 贴着 near 的高斯是**采集垃圾**
            // （糊在镜头上的贴脸高斯）—— 透视投影数值发散（中心能投到屏外十几万像素），渲染端
            // GPU 会把 near 前的部分 clip 成碎片，CPU 数学无法复刻它的实际可见区域。这类高斯
            // 在真值口径下会以"cw 最小"统治任意框的"最前表面"，把整个判定搅乱。排除。
            if (cw <= near || cw < Math.max(near, 0.01) * 5) {
                continue;
            }
            if (!proj2d(px, py, pz, cw0)) {
                continue;
            }
            // 罩屏幕布排除（2026-10-24 用户录屏"点天空选中黑雾"的根治）：中心远离视口
            // 超过 1.2 倍对角线（合法盖框大球中心屏外 ≤1 倍视口，不受影响）、而投影椭圆罩屏几十倍的高斯，是采集时糊在相机位置的垃圾层
            // （黑天空/雾幕）—— 它们不是视觉实体，渲染 pick pass 里也统治一切。合法的
            // "盖住框的大球"（语义 A）中心屏外通常在 1 倍视口内，不受影响。
            const diag3 = 1.2 * Math.hypot(W, H);
            if (cw0[0] < -diag3 || cw0[0] > W + diag3 || cw0[1] < -diag3 || cw0[1] > H + diag3) {
                continue;
            }
            // 圆形预筛（O(1)）：半径 = 2√2σ × 三轴模长（椭圆长轴的精确上界，不漏三轴叠加）
            const ea = Math.exp(s0[i]), eb = Math.exp(s1[i]), ec = Math.exp(s2[i]);
            const rPx = 2 * Math.SQRT2 * Math.sqrt(ea * ea + eb * eb + ec * ec) * focalPx / cw;
            const ddx0 = cw0[0] - click.x;
            const ddy0 = cw0[1] - click.y;
            const dist2 = ddx0 * ddx0 + ddy0 * ddy0;
            const pre = rPx * PRE_LIMIT;
            if (dist2 > pre * pre) {
                continue;
            }
            if (!hasCovariance) {
                // 没有旋转/缩放列（异常数据）：退回圆形判定（外椭圆整体）
                if (dist2 <= rPx * rPx) {
                    hits.push({ id: i, t: cw, depth: cw, tier: 'ellipse', ratio: Math.sqrt(dist2 / (rPx * rPx)) });
                }
                continue;
            }
            // ===== 2D 投影椭圆（**逐字复刻引擎雅可比法** —— 渲染画多大，判定就多大）=====
            // ⚠️ 2026-10-25（用户录屏"框选天空黑区，选中完全不相交的大雾高斯"）：旧实现用
            // "3 主轴端点精确投影"累积协方差 —— 对深度方向延伸的大高斯，端点视深变化大、透视
            // 非线性，端点投影飞出几百像素，CPU 椭圆远大于渲染环（框在渲染环外 70px 仍命中）。
            // 渲染端用的是**中心处一阶雅可比**（compute-gsplat-common / gsplatCorner），判定必须
            // 逐字同源。见 splat-ellipse2d.ts 顶部说明。
            const ell = computeSplatEllipse2D(
                mv, view.proj00, W, H,
                r0[i], r1[i], r2[i], r3[i],
                s0[i], s1[i], s2[i],
                lx, ly, lz,   // ⚠️ 实体**局部**坐标（mv 已含实体变换）
                op ? 1 / (1 + Math.exp(-op[i])) : null
            );
            if (!ell.ok) {
                continue;
            }
            const bx1 = ell.dirY;
            const by1 = -ell.dirX;
            const u = (ddx0 * ell.dirX + ddy0 * ell.dirY) / ell.rA;
            const vv = (ddx0 * bx1 + ddy0 * by1) / ell.rB;
            const nrm = u * u + vv * vv;   // 相对环（2√2σ 椭圆）的归一化距离平方 = 渲染的 A
            // 命中 = nrm ≤ 1（点在 2σ 椭圆内，覆盖"环的边界内"整块），环外（nrm>1）一律不选。
            if (nrm <= 1) {
                // 深度 = 前表面深度（射线 × 2σ 椭球面求交）；无交（透视极端）时退回中心深度。
                const sg0 = Math.exp(s0[i]), sg1 = Math.exp(s1[i]), sg2 = Math.exp(s2[i]);
                const tFront = splatFrontDistance(
                    rayDir[0], rayDir[1], rayDir[2],
                    camX - px, camY - py, camZ - pz,
                    wInv,
                    r0[i], r1[i], r2[i], r3[i],
                    1 / sg0, 1 / sg1, 1 / sg2
                );
                const depth = tFront >= 0 ? cw + tFront * dzRate : cw;
                hits.push({ id: i, t: depth, depth, tier: 'ellipse', ratio: Math.sqrt(nrm) });
            }
        }
        // 规则 ①：**最靠近摄像机的先选中** —— 排序键是**前表面深度**（视深度 w，越小越近）。
        // ⚠️ 2026-10-23 曾改成"按中心深度排"，2026-10-26 用户要求"只选取最靠近摄像机的高斯、
        // 被遮挡的不被选中"后改回前表面口径：中心深度 ≠ 眼睛看到的前表面（沿视线延伸的大高斯
        // 差很远），按中心排会出现"点上面选中下面"。
        const byDepth = (p: EllipseHit, q: EllipseHit) => p.depth - q.depth;
        hits.sort(byDepth);
        return hits;
    };

    // run a screen gesture: capture the pose, build one op per splat, hand them to history
    const runRangeSelection = async (
        spec: SelectionRegionSpec,
        opKind: 'add' | 'remove' | 'set' | 'intersect',
        splats: Splat[],
        bounds: { x0: number, y0: number, x1: number, y1: number }
    ) => {
        if (!splats.length) {
            return;
        }

        // 区域判定只有一处实现（selection-core.regionFromSpec）：主线程留一份给滑块重切，
        // worker 用 spec 还原一份给投影循环 —— 两边不可能漂移。
        const region = regionFromSpec(spec);

        // 新手友好：**新的一次框选从整段穿透开始**。范围属于"你正在微调的那一次选择"，上一次留下的
        // 最近/左右 不该悄悄把这一次裁掉（用户实测：框住塔却只选到塔身一半 —— 就是上一轮的滑块值
        // 还在生效）。先清掉旧手势再复位，这样复位事件不会触发一次没用的重切。
        rangeGesture = null;
        events.fire('selection.resetRange');
        selPhaseClear();

        const pose = poseSnapshot();
        const footprintPick = events.invoke('camera.mode') === 'rings';
        const surfaceOnly = !!events.invoke('selection.useDepth');
        const { near, far } = getDepthSelection();
        const entries: RangeEntry[] = [];

        for (const splat of splats) {
            const state = splat.splatData.getProp('state') as Uint8Array;
            const numSplats = splat.splatData.numSplats;
            if (!state || !numSplats) {
                continue;
            }

            // where the gaussians this gesture sees actually sit — along the view axis and inside the
            // box — in ONE subsampled pass: the sparse tails / margins get compressed so the first
            // push of any block already changes the selection (see tailFractions). On a 13M-splat
            // scene the full-scan version cost 1.5s per gesture; this is ~30ms
            const { extent, depthTails: tails, screenTails } = await analyzeEntry(splat, spec, region, pose, state, bounds);

            const distances = rangeDistances(extent.min, extent.max, near, far, tails);
            const view: SelectionRangeView = {
                ...pose,
                worldTransform: splat.worldTransform.data,
                ...distances,
                ...screenWindow(bounds, getScreenSelection(), screenTails),
                ...coreScreenWindow(bounds, screenTails),
                ...surfaceWindow({ extent } as RangeEntry)
            };

            // the selection as it stands, minus locked rows: a hidden splat is locked AND
            // still carries the selected bit (see HideSelectionOp).
            //
            // the projection cache is filled by this same pass, so later slider pushes are cheap:
            // O2 的 hit / managed 都是每 entry 一块的复用缓冲（推杆时 hit 只 fill(0) 再重写），
            // A3 的深度量化区间 = 模型沿视轴的深度范围（extent），两端因此精确、内部误差远小于窗口步长。
            //
            // 20M 上这一段（preMask + 全量投影 + 掩码 + managed 合并 + 120MB 缓存）就是那 1275ms 的
            // 主体，现在整段跑在 selection-worker 里；这里拿到的 preMask/hit/managed/cache 都是
            // **转移**回来的普通缓冲（零拷贝），后面的算子 / 滑块 / 撤销完全不需要知道自己换了线程。
            const { preMask, hit, managed, cache } = await entryMasks(splat, spec, region, view, extent, state, numSplats);

            // 屏幕手势的四条路线（X-Ray 关 = 只看可见表面；开 = 穿透）：
            //   centers + 穿透：沿用上面的解析掩码（按中心点，穿全深度）
            //   centers + 表面：解析掩码 ∩ 每像素最前表面 id（仍按中心点）
            //   rings   + 表面：可见 footprint 拾取（SplatRoom 原来的环模式语义）
            //   rings   + 穿透：footprint 全深度拾取（不按前表面裁）
            let ringPickMask: Uint8Array | null = null;
            let visiblePickMask: Uint8Array | null = null;
            if (spec.kind !== 'point' && (surfaceOnly || footprintPick)) {
                scene.camera.pickPrep(splat, opKind);
                const toNorm = () => ({
                    x: bounds.x0 / pose.width,
                    y: bounds.y0 / pose.height,
                    w: (bounds.x1 - bounds.x0) / pose.width,
                    h: (bounds.y1 - bounds.y0) / pose.height
                });
                const n0 = toNorm();
                const toSet = (ids: number[]) => {
                    const set = new Set<number>();
                    for (let i = 0; i < ids.length; i++) {
                        set.add(ids[i]);
                    }
                    return set;
                };
                if (surfaceOnly) {
                    if (footprintPick) {
                        // 环模式 + X-Ray 关 = SuperSplat 的 GPU id 拾取：
                        // 同一帧/同一投影/同一栅格化，按像素取最前 id，再按手势形状过滤。
                        // 不再用 CPU 的 ~48×48 粗 z-buffer（它与真实画面不一致，正是“选了画面外/漏画面内”的根因）。
                        const gpuPick = await phase('ringsGpuPick', () => scene.camera.pickVisibleIds(
                            n0.x, n0.y, n0.w, n0.h, region.contains
                        ));
                        const pick = gpuPick !== null ? gpuPick : await phase('ringsPick', () => (spec.kind === 'rect' ?
                            scene.camera.pickRectFootprint(n0.x, n0.y, n0.w, n0.h) :
                            spec.kind === 'alpha' ?
                                scene.camera.pickRectFootprint(n0.x, n0.y, n0.w, n0.h, region.contains) :
                                scene.camera.pickRect(n0.x, n0.y, n0.w, n0.h)));
                        const picked = toSet(pick);
                        await phase('ringsMask', () => {
                            hit.fill(0);
                            for (const id of picked) {
                                if (Number.isInteger(id) && id >= 0 && id < numSplats) {
                                    hit[id] = 255;
                                    managed[id] = 1;
                                }
                            }
                        });
                        console.log(`[v3] rings surface pick (${gpuPick !== null ? 'GPU id' : 'CPU fallback'}): ${picked.size} ids`);
                    } else {
                        // 中心模式 + X-Ray 关：SuperSplat 的 visible centers =
                        // **全屏** GPU 可见 id ∩ 中心在区域内的掩码。可见性不能在区域外重算：
                        // 一个中心在框内、但只在框外有可见像素的高斯，SuperSplat 仍算可见。
                        const gpuPick = await phase('centersGpuPick', () => scene.camera.pickVisibleIds(0, 0, 1, 1));
                        const pick = gpuPick !== null ? gpuPick : await phase('surfacePick', () => scene.camera.pickRectCpu(n0.x, n0.y, n0.w, n0.h));
                        const visible = new Uint8Array(numSplats);
                        let visibleCount = 0;
                        for (let i = 0; i < pick.length; i++) {
                            const id = pick[i];
                            if (Number.isInteger(id) && id >= 0 && id < numSplats && visible[id] === 0) {
                                visible[id] = 1;
                                visibleCount++;
                            }
                        }
                        await phase('surfaceMask', () => {
                            for (let i = 0; i < numSplats; i++) {
                                if (hit[i] !== 0 && visible[i] === 0) {
                                    hit[i] = 0;
                                }
                            }
                        });
                        visiblePickMask = visible;
                        console.log(`[v3] centers surface pick (${gpuPick !== null ? 'GPU id' : 'CPU fallback'}): ${visibleCount} ids`);
                    }
                } else {
                    // 环模式 + X-Ray 开：footprint 全深度拾取（不按前表面裁）。
                    const pick = await phase('ringsPickThrough', () => scene.camera.pickRectFootprintAll(
                        n0.x, n0.y, n0.w, n0.h,
                        spec.kind === 'alpha' ? region.contains : undefined
                    ));
                    const picked = toSet(pick);
                    await phase('ringsMask', () => {
                        hit.fill(0);
                        for (const id of picked) {
                            if (Number.isInteger(id) && id >= 0 && id < numSplats) {
                                hit[id] = 255;
                                managed[id] = 1;
                            }
                        }
                    });
                    console.log(`[v3] rings through pick: ${picked.size} ids`);
                }
                // footprint 模式记下底稿给范围滑块做交集（见 rangeMask）；
                // centers+surface 记录的是可见 id 掩码.
                if (!surfaceOnly || footprintPick) {
                    ringPickMask = hit;
                }
            }

            entries.push({
                splat,
                op: new SelectRangeOp(splat, preMask, hit, managed, selectionOps[opKind]),
                view,
                extent,
                cache,
                tails,
                screenTails,
                ringPick: ringPickMask,
                visiblePick: visiblePickMask,
                rangePick: null,
                preMask,
                hit,
                managed,
                opKind
            });
        }

        // SuperSplat 的表面单击：不看中心/椭圆，直接取点击像素 id pass 的**最前高斯**。
        // 环和中心两种模式在 X-Ray 关时都是这一条；id pass 与画面同源，所见即所点。
        let pointSurfaceHandled = false;
        if (spec.kind === 'point' && surfaceOnly && entries.length) {
            const picks: (number | null)[] = [];
            let allGpu = true;
            for (const entry of entries) {
                scene.camera.pickPrep(entry.splat, opKind);
                const id = await scene.camera.pickVisibleIdAtPixel(spec.x, spec.y);
                if (id === null) {
                    allGpu = false;
                    break;
                }
                picks.push(id);
            }
            if (allGpu) {
                for (let e = 0; e < entries.length; e++) {
                    const entry = entries[e];
                    const id = picks[e];
                    entry.hit.fill(0);
                    entry.managed.fill(0);
                    if (id !== null && id >= 0 && id < entry.hit.length) {
                        entry.hit[id] = 255;
                        entry.managed[id] = 1;
                    }
                    for (let i = 0; i < entry.preMask.length; i++) {
                        if (entry.preMask[i] !== 0) {
                            entry.managed[i] = 1;
                        }
                    }
                    entry.ringPick = entry.hit;
                    entry.visiblePick = null;
                    if (id !== null && id >= 0) {
                        console.log(`[v3] surface point GPU pick: #${id}`);
                    } else {
                        console.log('[v3] surface point GPU pick: empty');
                    }
                }
                pointSurfaceHandled = true;
            }
        }

        // 旧路径（GPU id 不可用时回退）：环模式单击用主线程椭圆判定。
        // X-Ray 关时取中心深度最前；X-Ray 开时整条射线上的全部椭圆命中都选中。
        if (spec.kind === 'point' && footprintPick && entries.length && !(surfaceOnly && pointSurfaceHandled)) {
            const cam = scene.camera;
            const proj = cam.camera.projectionMatrix.data;
            const focalPx = 0.5 * pose.height * proj[5];
            const near = (cam as any).near as number;
            for (const entry of entries) {
                const picks = ellipsePickAll(
                    entry.splat, entry.view, focalPx, near, { x: spec.x, y: spec.y }
                );
                // 先清空本手势掩码，下面完全由椭圆判定决定
                entry.hit.fill(0);
                entry.managed.fill(0);
                if (picks.length) {
                    if (surfaceOnly) {
                        const pre = entry.preMask;
                        let chosen = picks[0];   // 已按中心深度升序，最前在首位
                        // 对齐 SuperSplat 的 pickOp 语义：add 跳过已选中/锁定的、remove 只取已选中的。
                        if (opKind === 'add' && pre) {
                            for (const p of picks) {
                                if (pre[p.id] === 0) {
                                    chosen = p;
                                    break;
                                }
                            }
                        } else if (opKind === 'remove' && pre) {
                            for (const p of picks) {
                                if (pre[p.id] !== 0) {
                                    chosen = p;
                                    break;
                                }
                            }
                        }
                        entry.hit[chosen.id] = 255;
                        entry.managed[chosen.id] = 1;
                        console.log(`[v3] rings ellipse pick (${chosen.tier}): #${chosen.id} / ${picks.length} 命中 @ 深度=${chosen.depth.toFixed(3)}`);
                    } else {
                        for (const p of picks) {
                            entry.hit[p.id] = 255;
                            entry.managed[p.id] = 1;
                        }
                        console.log(`[v3] rings through ellipse pick: ${picks.length} 命中`);
                    }
                }
                for (let i = 0; i < entry.preMask.length; i++) {
                    if (entry.preMask[i] !== 0) {
                        entry.managed[i] = 1;
                    }
                }
                entry.ringPick = entry.hit;
            }
        }

        // 中心模式 + X-Ray 关：单击同样只在解析掩码（中心点落在点击框内）里保留
        // 每像素最前表面的采样；X-Ray 开时上面的解析掩码已经是穿透全深度。
        if (spec.kind === 'point' && !footprintPick && surfaceOnly && entries.length && !pointSurfaceHandled) {
            const n0 = {
                x: bounds.x0 / pose.width,
                y: bounds.y0 / pose.height,
                w: (bounds.x1 - bounds.x0) / pose.width,
                h: (bounds.y1 - bounds.y0) / pose.height
            };
            for (const entry of entries) {
                scene.camera.pickPrep(entry.splat, opKind);
                const pick = await scene.camera.pickRectCpu(n0.x, n0.y, n0.w, n0.h);
                const visible = new Uint8Array(entry.hit.length);
                for (let i = 0; i < pick.length; i++) {
                    const id = pick[i];
                    if (Number.isInteger(id) && id >= 0 && id < visible.length) {
                        visible[id] = 1;
                    }
                }
                for (let i = 0; i < entry.hit.length; i++) {
                    if (entry.hit[i] !== 0 && visible[i] === 0) {
                        entry.hit[i] = 0;
                    }
                }
                entry.visiblePick = visible;
            }
        }

        // 单击落空回退（A/B 两档，见 pointFallbackPick 的说明）：解析掩码全空时补选一个高斯。
        // 只改 hit/managed，op 在下面统一走 editHistory.add —— 撤销语义与正常单击完全一致
        // （一步 undo）。环模式（ringPick === hit 同一缓冲）同样受益：回退选的就是"最靠前的表面高斯"。
        // 总开关：__SPLATROOM_POINT_FALLBACK__ = false 关闭（排障/对照用）。
        // ⚠️ 环模式**不走**这个回退（2026-10-23，用户录屏：空白处单击/框选，右下角一个大高斯被选中）：
        // B 档用的是"2σ 最大轴圆"，极扁高斯的圆能罩住半个屏幕 —— 空白处一点就把远处的大球选上来。
        // 环模式的语义就是"点到环上才选中"（椭圆判定 + rim 擦边已经覆盖了所有看得见的环），
        // 点在空白处 = 没点到环 = 不选。这同时与框选的"真椭圆覆盖"口径一致。
        if (spec.kind === 'point' &&
            !footprintPick && !surfaceOnly &&
            (globalThis as any).__SPLATROOM_POINT_FALLBACK__ !== false) {
            let anyHit = false;
            for (const entry of entries) {
                const hit = entry.hit;
                for (let i = 0; i < hit.length; i++) {
                    if (hit[i] !== 0) {
                        anyHit = true;
                        break;
                    }
                }
                if (anyHit) {
                    break;
                }
            }
            if (!anyHit) {
                // focal（px/世界单位·深度 1 处）= proj[5] × 高度/2；near 取相机裁剪面，
                // 用于剔除"近于裁剪面"的高斯（渲染器裁掉它们，且其投影半径会爆炸）
                const focalPx = 0.5 * pose.height * scene.camera.camera.projectionMatrix.data[5];
                const near = (scene.camera as any).near as number;
                for (const entry of entries) {
                    const best = pointFallbackPick(entry.splat, entry.view, focalPx, near, { x: spec.x, y: spec.y });
                    if (best) {
                        entry.hit[best.id] = 255;
                        entry.managed[best.id] = 1;
                        const tier = best.tier === 'center' ? 'nearest-center' : 'covering-splat';
                        console.log(`[v3] point select empty → ${tier} fallback: #${best.id} @ ${best.distPx.toFixed(1)}px (footprint r=${best.rPx.toFixed(0)}px)`);
                    }
                }
            }
        }

        // applied through history so every gesture stays one undo step.
        // O1: 这批 op 的 do() 会各自 updateState(State.selected)（原本每次都跑一遍包围盒 pass），
        // 这里先声明"拖动中"，让它们并进同一次停手补算 —— 手势不走 pump，所以要自己点火。
        // 上一次手势/推杆排下的补算先取消：它只会挡在新手势前面，而新手势结束时会自己补算。
        const gestureSplats = entries.map(entry => entry.splat);
        cancelPendingBounds(gestureSplats);
        deferBounds(gestureSplats);
        await phase('applyMasks', async () => {
            for (const entry of entries) {
                await editHistory.add(entry.op);
            }
        });
        armBoundSettle();

        rangeGesture = entries.length ? { region, bounds, entries } : null;
        rangeOps.clear();
        entries.forEach(entry => rangeOps.add(entry.op));

        // A3: 模型超过投影缓存的字节预算（`CACHE_BYTES_PER_SPLAT × n > 192MB`，约 3200 万点）时
        // `createRangeCache` 返回 null —— 推杆会退回逐点重算（13M 上实测约 2 秒），
        // 以前这是**完全静默**的，用户只会觉得滑块坏了。把这件事报给范围浮条去显示。
        events.fire('selection.rangeCacheRefused', entries.length > 0 && entries.every(entry => !entry.cache));
    };

    // live re-cut while one of the three range controls moves. Recomputed as fast as the CPU
    // pass allows and always with the newest values: a drag fires 'change' far faster than a
    // 900k-splat pass finishes, so intermediate values are dropped rather than queued.
    let rangePumpBusy = false;
    let rangePending = false;
    // 复位（重置按钮 / 新手势开头）会让 selection-flags 触发一次 depthRange/screenRange，
    // 从而把一次"重切成全范围"排进 pump；epoch 用来作废那一轮（复位不该改已提交的选区）。
    let rangeEpoch = 0;

    // ---- O1: 拖动期间合并包围盒重算（见 docs/audit/00-总结.md O1 / 01-量级复查-perf.md O1）
    // 一次拖动会推几十上百次，而每次 `Splat.updateState(State.selected)` 原本都要跑一遍
    // 「GPU 包围盒 pass + waitForGpuDrain（整一帧）+ 4 次同步回读 + JS 归约」：
    // 2000 点实测 10–18ms（占一次推杆的 95%）、93 万点 ~20ms、13M 上 58–75ms（拖动中因为要等
    // 一整帧，实测摊到 ~200ms/杆，12 杆共 2.4 秒）。
    // 这次 pass 对"只是选中位变了"毫无必要：localBound 由非删除行归约（bound-shader 只跳 bit 4），
    // selectionBound 的唯一读点是变换手柄的枢轴。所以拖动期间只置脏，**停手后补算一次**。
    //
    // 定时器只在 **pump 真正排空** 的那一刻重置 —— 这一条是必须的：13M 上一杆本身要 370ms，
    // 比 120ms 的窗口还长，若按"每次推杆都重置"（第一版就是这么写的），定时器会在拖动过程中
    // 到点、每杆白跑一次 pass（实测 12 杆 12 次 pass，等于没省）。按排空点重置之后：
    //   • 小模型（一杆 1ms、指针每 ~16ms 推一次）⇒ pump 每轮都排空，但每次都会被下一杆重置，
    //     拖动期间永不点火；
    //   • 大模型（一杆 370ms、期间积压几十个中间值）⇒ pump 一直不排空，拖动期间一次都不跑。
    const BOUND_SETTLE_MS = 120;
    const deferredBoundSplats = new Set<Splat>();
    let boundSettleTimer: ReturnType<typeof setTimeout> | null = null;

    const flushDeferredBounds = async () => {
        boundSettleTimer = null;
        const pending = Array.from(deferredBoundSplats);
        deferredBoundSplats.clear();
        if (!pending.length) {
            return;
        }
        // 停止推迟：即使这个模型已经被卸载，也不能把标记留在对象上
        for (const splat of pending) {
            splat.boundsDeferred = false;
        }
        // 等待期间模型可能已经卸载；只处理还挂在场景里的（destroy 后 gsplat 实例为空）
        const alive = scene.getElementsByType(ElementType.splat) as Splat[];
        const live = pending.filter(splat => alive.includes(splat));
        if (!live.length) {
            return;
        }
        // CalcBound 的渲染目标与回读缓冲是共享的，必须走同一条队列
        // （splats-transform-handler 里有同样的注释），所以这里也 enqueue。
        await scene.commandQueue.enqueue(async () => {
            for (const splat of live) {
                await splat.refreshDeferredBounds();
            }
        });
    };

    // 推迟这一批模型的包围盒重算（只打标记，不点火）
    const deferBounds = (splats: Splat[]) => {
        for (const splat of splats) {
            splat.boundsDeferred = true;
            deferredBoundSplats.add(splat);
        }
    };

    // 撤销"还没点火"的补算安排。用途：用户刚推完滑块（或刚框选完）就立刻开始下一次框选时，
    // 上一次排下的 120ms 补算会正好挤进 commandQueue，把新框选的操作挡在它后面（13M 上一次
    // 包围盒 pass 25–75ms，而且它还要让出一帧）—— 表现就是「点一下要等一下才选中」。
    // 新的框选本来就会重新标记并在自己结束时补算，所以这里直接取消它。
    const cancelPendingBounds = (splats: Splat[]) => {
        for (const splat of splats) {
            deferredBoundSplats.delete(splat);
        }
        if (deferredBoundSplats.size === 0 && boundSettleTimer !== null) {
            clearTimeout(boundSettleTimer);
            boundSettleTimer = null;
        }
    };

    // "再没人推了"之后再补算一次
    const armBoundSettle = () => {
        if (boundSettleTimer !== null) {
            clearTimeout(boundSettleTimer);
        }
        boundSettleTimer = setTimeout(() => {
            void flushDeferredBounds();
        }, BOUND_SETTLE_MS);
    };

    const pumpRange = async () => {
        if (rangePumpBusy) {
            return;
        }
        rangePumpBusy = true;
        try {
            while (rangePending) {
                const gesture = rangeGesture;
                const epoch = rangeEpoch;
                rangePending = false;
                if (!gesture) {
                    continue;
                }
                deferBounds(gesture.entries.map(entry => entry.splat));
                // 2026-10-20 审查修复（P1-6）：滑块重放走 `commandQueue` 而不是 EditHistory，
                // 不会触发 `edit.beforeApply` 的全分辨率钉住 ⇒ 代理层在绑时按代理行号写状态
                // （行号错位，改错行）。`restoreFullResolution` 在没有代理层时是空操作，不拖慢滑块。
                await events.invoke('edit.beforeApply');
                // 2026-10-21：这一轮是不是"复位"引发的？复位只该把滑块拨回 0/100，
                // **不该把已提交的选区重切成全穿透**（用户报"退回的同时选区也退回"）。
                // 复位的 depthRange/screenRange 事件会在 epoch 上留下痕迹 ⇒ 这里作废。
                if (epoch !== rangeEpoch) {
                    continue;
                }
                for (const entry of gesture.entries) {
                    entry.op.setMask(rangeMask(gesture, entry));
                    await scene.commandQueue.enqueue(() => entry.op.do());
                }
            }
        } finally {
            rangePumpBusy = false;
            // pump 排空 = 最后一次推杆已经落地，此刻才点火（见上面的注释）
            armBoundSettle();
        }
    };

    const requestRange = () => {
        if (!rangeGesture) {
            return;
        }
        rangePending = true;
        void pumpRange();
    };

    events.on('selection.depthRange', requestRange);
    events.on('selection.screenRange', requestRange);

    // 范围"复位"（重置按钮 / 新手势开头）只复位滑块，不再重切已提交的选区（2026-10-21）。
    // 复位会在 selection-flags 里同步触发 depthRange/screenRange ⇒ requestRange 已把 pump 排上，
    // 这里把 epoch 加一，pump 在那个 await 之后发现 epoch 变了就放弃这一轮重切。
    events.on('selection.resetRange', () => {
        rangeEpoch++;
        rangePending = false;
    });

    // 选中"选择工具"的那一刻就把 x/y/z 开始推进 worker（分块 + 让出宏任务，主线程每次占用几毫秒）。
    // 目的：别让 240MB 的上传压在**第一次手势**上 —— 否则第一次框选的端到端里会多出一段上传时间。
    // 名字与 selection-depth-bar.ts 的 TOOLS_WITH_RANGE 一致。
    const SELECTION_TOOLS = new Set(['rectSelection', 'lassoSelection', 'polygonSelection', 'brushSelection', 'floodSelection']);
    events.on('tool.activated', (name: string | null) => {
        if (name && SELECTION_TOOLS.has(name)) {
            prewarmSplats(selectedSplats());
        }
    });

    events.function('select.rect', async (op: 'add'|'remove'|'set'|'intersect', rect: { start: { x: number, y: number }, end: { x: number, y: number } }) => {
        const { width, height } = scene.targetSize;
        const px0 = Math.min(rect.start.x, rect.end.x) * width;
        const px1 = Math.max(rect.start.x, rect.end.x) * width;
        const py0 = Math.min(rect.start.y, rect.end.y) * height;
        const py1 = Math.max(rect.start.y, rect.end.y) * height;

        await runRangeSelection(
            { kind: 'rect', px0, py0, px1, py1 },
            op,
            selectedSplats(),
            { x0: px0, y0: py0, x1: px1, y1: py1 }
        );
    });

    // lasso / polygon / 2D brush strokes: the region is the stroke's own alpha, read out
    // of the canvas ONCE. The old path called getImageData per candidate splat, which on
    // a 931k model meant hundreds of thousands of canvas reads inside the selection loop.
    events.function('select.byMask', async (op: 'add'|'remove'|'set'|'intersect', canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) => {
        const { width, height } = scene.targetSize;
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        const cw = canvas.width;
        const ch = canvas.height;
        const alpha = new Uint8Array(cw * ch);
        // the stroke's bounding box comes out of the same pass: the 左右 / 上下 ranges are
        // percentages of it, so a lasso gets the same "trim what I drew" feel as a rect
        let bx0 = cw - 1;
        let by0 = ch - 1;
        let bx1 = 0;
        let by1 = 0;
        for (let i = 0; i < alpha.length; i++) {
            const a = image.data[i * 4 + 3];
            alpha[i] = a;
            if (a > 0) {
                const px = i % cw;
                const py = (i - px) / cw;
                if (px < bx0) bx0 = px;
                if (px > bx1) bx1 = px;
                if (py < by0) by0 = py;
                if (py > by1) by1 = py;
            }
        }
        const empty = bx1 < bx0 || by1 < by0;

        await runRangeSelection(
            // 判定实现只有一份：selection-core.regionFromSpec（主线程与 worker 共用）
            { kind: 'alpha', alpha, cw, ch, width, height },
            op,
            selectedSplats(),
            // canvas pixels -> device pixels (the same mapping the region test uses)
            empty ? { x0: 0, y0: 0, x1: 0, y1: 0 } : {
                x0: (bx0 / cw) * width,
                y0: (by0 / ch) * height,
                x1: ((bx1 + 1) / cw) * width,
                y1: ((by1 + 1) / ch) * height
            }
        );
    });

    // ---- L1/L2 语义区域选择（地面 / 水域）----
    // 用 RANSAC 平面检测 + 水域特征把"地面/水面"高斯选中（255 掩码），
    // 复用现有 SelectOp 选区管线；可配合"熨平"（semantic.flatten）。
    events.function('semantic.select', async (region: 'ground' | 'water' | 'both', selectOp: 'add'|'remove'|'set'|'intersect' = 'set') => {
        const splat = events.invoke('selection') as Splat;
        if (!splat) return { ok: false, reason: 'no-selection' } as const;
        const result = await semanticSelect(splat, { region });
        // 掩码 0/1 → 0/255（SelectOp 约定 255 = hit）
        const mask = new Uint8Array(result.selection.length);
        for (let i = 0; i < result.selection.length; i++) {
            mask[i] = result.selection[i] ? 255 : 0;
        }
        events.fire('edit.add', new SelectOp(splat, selectOp, mask));
        return {
            ok: true,
            ground: result.counts.ground,
            water: result.counts.water,
            region
        } as const;
    });

    // 语义地面熨平：识别最大平面后执行 applyFix（整平 + 补漏），
    // 结果直接替换 splat 数据（先做验证用；历史化后续接入）。
    events.function('semantic.flatten', async (options?: { detect?: { distanceTol?: number; iterations?: number; minInliers?: number }; fix?: object }) => {
        const splat = events.invoke('selection') as Splat;
        if (!splat) return { ok: false, reason: 'no-selection' } as const;
        const result = await semanticSelect(splat, {
            region: 'ground',
            flattenGround: true,
            detect: options?.detect,
            fix: options?.fix
        });
        if (!result.fixed) return { ok: false, reason: 'no-plane' } as const;

        // GSplatData → Asset（沿用 surfaceRefine 的 undo/redo 模式）
        const device = splat.scene.app.graphicsDevice;
        const undoResource = new GSplatResource(device, splat.splatData);
        const undoAsset = new Asset('semantic-flatten-undo', 'gsplat', {
            url: `semantic-flatten-undo-${Date.now()}-${splat.name || 'splat'}`,
            filename: splat.name || 'splat'
        });
        undoAsset.resource = undoResource;
        undoAsset.loaded = true;
        undoAsset.loading = false;
        splat.scene.app.assets.add(undoAsset);

        const newResource = new GSplatResource(device, result.fixed);
        const newAsset = new Asset('semantic-flatten-new', 'gsplat', {
            url: `semantic-flatten-new-${Date.now()}-${splat.name || 'splat'}`,
            filename: splat.name || 'splat'
        });
        newAsset.resource = newResource;
        newAsset.loaded = true;
        newAsset.loading = false;
        splat.scene.app.assets.add(newAsset);

        const op = new SurfaceRefineOp(splat, newAsset, undoAsset);
        void editHistory.add(op);
        scene.forceRender = true;

        return {
            ok: true,
            flattened: result.counts.ground,
            fixed: result.fixed
        } as const;
    });

    // a click without a drag: the region is a small box under the cursor (a strict single
    // pixel is too brittle - on a coarse model no splat lands exactly there, and touch
    // input has its own slack), so with the default range the click selects the column
    // through the model that the rect tool would. The depth-range sliders narrow it.
    events.function('select.point', async (op: 'add'|'remove'|'set'|'intersect', point: { x: number, y: number }) => {
        const { width, height } = scene.targetSize;
        const clickX = Math.min(width - 1, Math.max(0, Math.floor(point.x * width)));
        const clickY = Math.min(height - 1, Math.max(0, Math.floor(point.y * height)));
        const slack = 3;

        await runRangeSelection(
            { kind: 'point', x: clickX, y: clickY, slack },
            op,
            selectedSplats(),
            { x0: clickX - slack, y0: clickY - slack, x1: clickX + slack, y1: clickY + slack }
        );
    });

    // Eyedropper selection with SelectOp so undo/redo and selection state updates remain consistent.
    // Threshold acts as a per-channel absolute difference: 0 only matches identical colors while 1 matches everything.
    // TO DO:
    // -  alternative distance metrics such as HSV.
    // -  alternative UI for threshold, two handles for min/max?
    events.function('select.colorMatch', async (op: 'add'|'remove'|'set'|'intersect', point: { x: number, y: number }, threshold = 0) => {
        const splats = selectedSplats();
        const targetSize = scene.targetSize;
        if (!splats.length || !targetSize || !point) {
            return;
        }

        const { width, height } = targetSize;
        if (!width || !height) {
            return;
        }

        // Clamp normalized coordinates to valid range
        const nx = Math.max(0, Math.min(1, point.x));
        const ny = Math.max(0, Math.min(1, point.y));
        const colorThreshold = Math.min(1, Math.max(0, Number.isFinite(threshold) ? threshold : 0));

        for (const splat of splats) {
            scene.camera.pickPrep(splat, 'set');
            // Use normalized coordinates with minimal size for single pixel pick
            const pickBuffer = await scene.camera.pickRect(nx, ny, 1 / width, 1 / height);
            const pickId = pickBuffer?.[0];
            if (pickId === undefined || pickId === 0xffffffff) {
                continue;
            }

            const reds = splat.splatData.getProp('f_dc_0') as Float32Array;
            const greens = splat.splatData.getProp('f_dc_1') as Float32Array;
            const blues = splat.splatData.getProp('f_dc_2') as Float32Array;
            // validate pickId and color channels exist
            if (!reds || !greens || !blues || pickId < 0 || pickId >= reds.length) {
                continue;
            }
            // decode color channels for the reference pixel
            const refR = decodeColorChannel(reds[pickId]);
            const refG = decodeColorChannel(greens[pickId]);
            const refB = decodeColorChannel(blues[pickId]);

            // materialize hits into an owned mask up front; SelectOp consumes
            // a committed snapshot.
            const numSplats = splat.splatData.numSplats;
            const mask = new Uint8Array(numSplats);
            for (let i = 0; i < numSplats; i++) {
                if (Math.abs(decodeColorChannel(reds[i]) - refR) <= colorThreshold &&
                    Math.abs(decodeColorChannel(greens[i]) - refG) <= colorThreshold &&
                    Math.abs(decodeColorChannel(blues[i]) - refB) <= colorThreshold) {
                    mask[i] = 255;
                }
            }

            events.fire('edit.add', new SelectOp(splat, op, mask));
        }
    });

    events.on('select.hide', () => {
        selectedSplats().forEach((splat) => {
            events.fire('edit.add', new HideSelectionOp(splat));
        });
    });

    events.on('select.unhide', () => {
        // filter 不能用 `!op.ranges.empty`：StateOp 的 ranges 是**执行那一刻**才由
        // captureRanges() 数出来的（见 StateOp 构造注释——op 是排队执行的，构造与执行
        // 之间可能插进别的 op），构造时恒为空 ⇒ 曾经这个 filter 把每个 UnhideAllOp
        // 都滤掉，"全部显示"永远不执行（2026-10-01 实测 numLocked 置位后 unhide 不回 0）。
        // 用 numLocked 判"这个 splat 有没有可恢复的行"，语义等价且构造期可得。
        const ops = (scene.getElementsByType(ElementType.splat) as Splat[])
        .filter(splat => splat.state.numLocked > 0)
        .map(splat => new UnhideAllOp(splat));

        if (ops.length > 0) {
            events.fire('edit.add', ops.length === 1 ? ops[0] : new MultiOp(ops));
        }
    });

    events.on('select.delete', () => {
        // Don't delete gaussians when a point-placing tool is active (backspace deletes its points instead)
        if (['measure', 'orient'].includes(events.invoke('tool.active'))) {
            return;
        }
        // Don't delete gaussians while a polygon selection is in progress (backspace removes the last point instead)
        if (events.invoke('polygonSelection.removeLastPoint')) {
            return;
        }
        selectedSplats().forEach((splat) => {
            editHistory.add(new DeleteSelectionOp(splat));
        });
    });

    // restore (undelete) selected+deleted gaussians
    events.on('edit.undelete', () => {
        selectedSplats().forEach((splat) => {
            editHistory.add(new UndeleteSelectionOp(splat));
        });
    });

    const performSelectionFunc = async (func: 'duplicate' | 'separate') => {
        const splats = selectedSplats();

        // A2 尾巴 / 用户报的 ④：这里原来用 MemoryFileSystem，它的 close() 会把整份输出拼成
        // 一整块连续内存（实测 93 万点导出 231MB ⇒ 一次 209.7MB 的单次分配，随输出线性放大）。
        // 换成按块收集 → 直接拼 Blob：字节一样，但没有 O(输出) 的单次分配。
        const blobFs = new BlobFileSystem();

        await writeSplatFile(splats, {
            maxSHBands: 3,
            selected: true
        }, 'ply', 'output.ply', {}, blobFs);

        const writer = blobFs.writers.get('output.ply');

        if (writer) {
            const splat = splats[0];

            const blob = writer.blob;
            const filename = `${removeExtension(splat.filename)}.ply`;
            const fileSystem = new MappedReadFileSystem();
            fileSystem.addFile(filename, blob);
            const copy = await scene.assetLoader.load(filename, fileSystem);

            if (func === 'separate') {
                // delete the selected gaussians from EVERY source splat (the
                // merged copy holds all of them); a single DeleteSelectionOp
                // would leave the other splats' selections duplicated
                editHistory.add(new MultiOp([
                    ...splats.map(s => new DeleteSelectionOp(s)),
                    new AddSplatOp(scene, copy)
                ]));
            } else {
                editHistory.add(new AddSplatOp(scene, copy));
            }
        }
    };

    // duplicate the current selection
    events.on('edit.duplicate', async () => {
        await performSelectionFunc('duplicate');
    });

    events.on('edit.separate', async () => {
        await performSelectionFunc('separate');
    });

    // ------- clipboard (copy / cut / paste) -------
    // in-memory clipboard stores serialized PLY blob of selected gaussians
    let clipboard: { blob: Blob, filename: string } | null = null;

    // returns true if clipboard has data ready to paste
    events.function('clipboard.has', () => clipboard !== null);

    // copy selected gaussians to in-memory clipboard
    events.on('edit.copy', async () => {
        const splats = selectedSplats();
        if (splats.length === 0) return;

        const splat = splats[0];
        const blobFs = new BlobFileSystem();
        await writeSplatFile(splats, {
            maxSHBands: 3,
            selected: true
        }, 'ply', 'output.ply', {}, blobFs);

        const writer = blobFs.writers.get('output.ply');
        if (writer) {
            clipboard = {
                blob: writer.blob,
                filename: `${removeExtension(splat.filename)}_copy.ply`
            };
        }
    });

    // cut: copy to clipboard then delete selection
    events.on('edit.cut', async () => {
        const splats = selectedSplats();
        if (splats.length === 0) return;

        // copy first
        const splat = splats[0];
        const blobFs = new BlobFileSystem();
        await writeSplatFile(splats, {
            maxSHBands: 3,
            selected: true
        }, 'ply', 'output.ply', {}, blobFs);

        const writer = blobFs.writers.get('output.ply');
        if (writer) {
            clipboard = {
                blob: writer.blob,
                filename: `${removeExtension(splat.filename)}_copy.ply`
            };
            // now delete the selection
            // 2026-10-20 审查修复（P1-5）：上面 `writeSplatFile(splats, …)` 拷贝的是**所有**选中
            // splat 的选区，原来只对 `splats[0]` 删除 ⇒ 多元素场景其余 splat 的选区点被复制进
            // 剪贴板却留在场景里（数据重复）。每个元素都要删，用 MultiOp 保持一次 Ctrl+Z。
            if (splats.length === 1) {
                editHistory.add(new DeleteSelectionOp(splats[0]));
            } else {
                editHistory.add(new MultiOp(splats.map(s => new DeleteSelectionOp(s))));
            }
        }
    });

    // paste: load from clipboard and add to current scene
    events.on('edit.paste', async () => {
        if (!clipboard) return;
        const fileSystem = new MappedReadFileSystem();
        fileSystem.addFile(clipboard.filename, clipboard.blob);
        const copy = await scene.assetLoader.load(clipboard.filename, fileSystem);
        editHistory.add(new AddSplatOp(scene, copy));
    });

    // paste as new scene: create empty scene then paste
    events.on('edit.pasteAsNewScene', async () => {
        if (!clipboard) return;
        // create new empty scene (may prompt for unsaved changes confirmation)
        const result = await events.invoke('doc.new');
        // doc.new returns false if user cancelled the confirmation dialog
        if (result === false) return;
        const fileSystem = new MappedReadFileSystem();
        fileSystem.addFile(clipboard.filename, clipboard.blob);
        const copy = await scene.assetLoader.load(clipboard.filename, fileSystem);
        editHistory.add(new AddSplatOp(scene, copy));
    });

    events.on('scene.reset', () => {
        selectedSplats().forEach((splat) => {
            editHistory.add(new ResetOp(splat));
        });
    });

    // floater removal / cluster filter: one undoable step for every selected model.
    //
    // The caller sends one mask PER MODEL (each is detected against that model's own data) plus
    // whether to delete. Selecting and deleting have to be separate ops in that order:
    // DeleteSelectionOp takes "what is selected" as its input, and the mask is only turned into a
    // selection by the SelectOp before it.
    events.on('floater.apply', (data: { targets: { splat: Splat, mask: Uint8Array }[], remove: boolean, count: number }) => {
        const ops: EditOp[] = [];
        for (const { splat, mask } of data.targets) {
            ops.push(
                new SelectNoneOp(splat),
                new SelectOp(splat, 'add', mask)
            );
            if (data.remove) {
                ops.push(new DeleteSelectionOp(splat));
            }
        }
        if (ops.length) {
            events.fire('edit.add', ops.length === 1 ? ops[0] : new MultiOp(ops));
        }
    });

    // ---- heal tool: depth-limited lasso selection ----
    // Uses ID picking (frontmost splats only) to avoid selecting far-away points
    events.function('heal.select', async (op: 'add'|'remove'|'set'|'intersect', canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) => {
        const depthThreshold = events.invoke('heal.depthThreshold') ?? 0.15;

        for (const splat of selectedSplats()) {
            const mask = context.getImageData(0, 0, canvas.width, canvas.height);

            // calculate mask bounds
            let mx0 = mask.width - 1;
            let my0 = mask.height - 1;
            let mx1 = 0;
            let my1 = 0;
            for (let y = 0; y < mask.height; ++y) {
                for (let x = 0; x < mask.width; ++x) {
                    if (mask.data[(y * mask.width + x) * 4 + 3] === 255) {
                        mx0 = Math.min(mx0, x);
                        my0 = Math.min(my0, y);
                        mx1 = Math.max(mx1, x);
                        my1 = Math.max(my1, y);
                    }
                }
            }

            if (mx1 < mx0 || my1 < my0) continue;

            // Convert mask bounds to normalized coordinates
            const nx0 = mx0 / mask.width;
            const ny0 = my0 / mask.height;
            const nx1 = (mx1 + 1) / mask.width;
            const ny1 = (my1 + 1) / mask.height;
            const nw = nx1 - nx0;
            const nh = ny1 - ny0;

            // Step 1: ID picking for front-most splat depth reference
            scene.camera.pickPrep(splat, 'set');
            const pick = await scene.camera.pickRect(nx0, ny0, nw, nh);

            const { width, height } = scene.targetSize;
            const px = Math.floor(nx0 * width);
            const py = Math.floor(ny0 * height);
            const pw = Math.max(1, Math.ceil((nx0 + nw) * width) - px);
            const ph = Math.max(1, Math.ceil((ny0 + nh) * height) - py);

            // Step 2: Get splat data and camera matrix
            const splatData = splat.splatData;
            const xs = splatData.getProp('x');
            const ys = splatData.getProp('y');
            const zs = splatData.getProp('z');
            const numSplats = splatData.numSplats;
            const stateData = splat.state.data;

            const camEntity = scene.camera.camera;
            mat.mul2(camEntity.camera._viewProjMat, splat.worldTransform);

            // Step 3: Build depth reference map from front-most splats
            // clip.w = -viewSpaceZ = distance along camera forward axis (linear, world units)
            const depthMap = new Float32Array(pw * ph);
            depthMap.fill(Infinity);
            const selected = new Set<number>();

            for (let y = 0; y < ph; ++y) {
                for (let x = 0; x < pw; ++x) {
                    const mx = Math.floor((nx0 + x / width) * mask.width);
                    const my = Math.floor((ny0 + y / height) * mask.height);
                    if (mask.data[(my * mask.width + mx) * 4] === 255) {
                        const id = pick[(ph - 1 - y) * pw + x];
                        if (id !== 0xffffffff && id < numSplats) {
                            selected.add(id);
                            // Compute view-space depth from clip.w
                            vec4.set(xs[id], ys[id], zs[id], 1.0);
                            mat.transformVec4(vec4, vec4);
                            depthMap[y * pw + x] = vec4.w > 0 ? vec4.w : Infinity;
                        }
                    }
                }
            }

            // Step 4: Project ALL non-deleted splats to screen space
            // Select those within the mask AND within depth threshold of front-most
            for (let i = 0; i < numSplats; i++) {
                if (selected.has(i)) continue;
                if ((stateData[i] & 4) !== 0) continue; // skip deleted

                vec4.set(xs[i], ys[i], zs[i], 1.0);
                mat.transformVec4(vec4, vec4);

                if (vec4.w <= 0) continue; // behind camera

                // Screen-space position
                const sx = (vec4.x / vec4.w * 0.5 + 0.5) * width;
                const sy = (-vec4.y / vec4.w * 0.5 + 0.5) * height;

                // Check if within pick rect
                const pickX = Math.floor(sx - px);
                const pickY = Math.floor(sy - py);
                if (pickX < 0 || pickX >= pw || pickY < 0 || pickY >= ph) continue;

                // Check if within mask
                const mx = Math.floor(sx / width * mask.width);
                const my = Math.floor(sy / height * mask.height);
                if (mx < 0 || mx >= mask.width || my < 0 || my >= mask.height) continue;
                if (mask.data[(my * mask.width + mx) * 4] !== 255) continue;

                // Depth check: view-space distance from camera
                const splatDepth = vec4.w;
                const frontDepth = depthMap[pickY * pw + pickX];

                if (frontDepth !== Infinity && (splatDepth - frontDepth) <= depthThreshold) {
                    selected.add(i);
                }
            }

            const sortedIds = new Uint32Array(selected).sort();
            if (sortedIds.length > 0) {
                events.fire('edit.add', new SelectOp(splat, op, sortedIds));
            }
        }
    });

    // ---- heal tool: apply inpainting ----
    events.on('heal.apply', (params: HealParams) => {
        try {
            const splats = selectedSplats();
            if (splats.length === 0) return;

            for (const splat of splats) {
                const selectedIndices = getSelectedIndices(splat);
                if (selectedIndices.length === 0) continue;

                // Generate new splat data via inpainting
                const result = healInpaint(splat, selectedIndices, params);
                if (result.count === 0) continue;

                // Build new GSplatData
                const gsplatData = new GSplatData(result.elements);
                const asset = scene.assetLoader.createGSplatAsset(gsplatData, 'heal-patch.ply');
                const newSplat = new Splat(asset, new Quat());

                // Copy entity transform from source so positions align
                newSplat.entity.setLocalPosition(splat.entity.getLocalPosition());
                newSplat.entity.setLocalRotation(splat.entity.getLocalRotation());
                newSplat.entity.setLocalScale(splat.entity.getLocalScale());

                // Delete selected splats + add new patch splat as single undoable op.
                // The SelectSplatOp at the end re-selects the source splat after
                // AddSplatOp.do() triggers scene.elementAdded (which would otherwise
                // change selection to the patch). It also re-selects the source on
                // undo, after AddSplatOp.undo() removes the patch and the
                // scene.elementRemoved handler may set selection to null.
                const sourceSplat = splat;
                events.fire('edit.add', new MultiOp([
                    new DeleteSelectionOp(sourceSplat),
                    new AddSplatOp(scene, newSplat),
                    {
                        name: 'reselectSource',
                        do: () => {
                            events.fire('selection', sourceSplat);
                        },
                        undo: () => {
                            events.fire('selection', sourceSplat);
                        },
                        destroy: () => {}
                    } as any
                ]));
            }
        } catch (err) {
            console.error('[heal.apply] ERROR:', err);
        }
    });

    // ---- planar-fix tool: box-defined slab, fit a plane, flatten / fill ----
    // The tool builds an oriented BOX on the selected splat and converts it into
    // a PlanarFixSession (splat-local plane + slab thickness + in-plane extents).
    // It streams the session to us via `planarfix.sessionChanged`; detect/apply
    // read the latest stored session.
    let planarSession: PlanarFixSession | null = null;

    events.on('planarfix.sessionChanged', (session: PlanarFixSession) => {
        planarSession = session;
    });

    // detect floaters / uneven splats / holes within the slab (updates panel)
    events.on('planarfix.detect', (params: PlanarFixParams) => {
        const splat = events.invoke('selection') as Splat | undefined;
        const empty = { floating: 0, uneven: 0, holes: 0, candidates: 0 };
        if (!splat || !planarSession) {
            events.fire('planarfix.detected', empty);
            return;
        }
        try {
            const res = detectProblems(splat, planarSession, params);
            events.fire('planarfix.detected', {
                floating: res.floating.length,
                uneven: res.uneven.length,
                holes: res.holes,
                candidates: res.candidates
            });
        } catch (err) {
            console.error('[planarfix.detect] ERROR:', err);
            events.fire('planarfix.detected', empty);
        }
    });

    // apply fix (flatten + fill + optional floater removal) as one undoable op
    events.on('planarfix.apply', async (params: PlanarFixParams) => {
        const splat = events.invoke('selection') as Splat | undefined;
        if (!splat || !planarSession) return;
        events.fire('startSpinner');
        try {
            const device = splat.scene.app.graphicsDevice;

            const undoResource = new GSplatResource(device, splat.splatData);
            const undoAsset = new Asset('planarfix-undo', 'gsplat', {
                url: `planarfix-undo-${Date.now()}-${splat.name || 'splat'}`,
                filename: splat.name || 'splat'
            });
            undoAsset.resource = undoResource;
            undoAsset.loaded = true;
            undoAsset.loading = false;
            splat.scene.app.assets.add(undoAsset);

            const newData = applyFix(splat, planarSession, params);
            const asset = scene.assetLoader.createGSplatAsset(newData, 'planar-fix.ply');
            const op = new SurfaceRefineOp(splat, asset, undoAsset);
            await editHistory.add(op);

            events.fire('planarfix.applied');
        } catch (err) {
            console.error('[planarfix.apply] ERROR:', err);
        } finally {
            events.fire('stopSpinner');
        }
    });

    // camera mode (visual: centers/rings)

    let activeMode = 'centers';

    const setCameraMode = (mode: string) => {
        if (mode !== activeMode) {
            activeMode = mode;
            events.fire('camera.mode', activeMode);
            // Markers and X-Ray are independent switches in SuperSplat; mode
            // changes only switch what the selection tools hit.
        }
    };

    events.function('camera.mode', () => {
        return activeMode;
    });

    events.on('camera.setMode', (mode: string) => {
        setCameraMode(mode);
    });

    events.on('camera.toggleMode', () => {
        setCameraMode(events.invoke('camera.mode') === 'centers' ? 'rings' : 'centers');
    });

    // camera control mode (orbit / fly / walk)

    let controlMode: 'orbit' | 'fly' | 'walk' = 'orbit';

    const setControlMode = (mode: 'orbit' | 'fly' | 'walk') => {
        if (mode === controlMode) return;
        const cam = scene.camera;
        if (mode === 'fly' || mode === 'walk') {
            // snapshot the current orbit view so reset-camera / exiting back to
            // orbit can restore it later
            cam.flyEntryPose = {
                azim: cam.azim,
                elev: cam.elevation,
                focalPoint: cam.focalPoint.clone(),
                distance: cam.distance
            };
        }
        if (mode === 'walk') {
            // first-person floor traversal at eye height above the scene floor
            const bound = scene.bound;
            const groundY = bound && Number.isFinite(bound.center.y) ?
                bound.center.y - bound.halfExtents.y :
                0;
            const eyeH = Math.max(cam.sceneRadius * 0.04, 0.05);
            cam.prepareWalk(groundY, eyeH);
        } else if (controlMode === 'walk') {
            // leaving walk: re-point orbit at the current first-person pose
            cam.exitWalk();
        } else if (mode === 'orbit') {
            // switching back to orbit: discard any frozen camera position
            // left over from fly-mode look() or auto-rotate, so the camera
            // resumes rotating around the focal point.
            cam.lookCameraPos = null;
        }
        controlMode = mode;
        cam.controlMode = mode;
        events.fire('camera.controlMode', controlMode);
    };

    events.function('camera.controlMode', () => {
        return controlMode;
    });

    events.on('camera.setControlMode', (mode: 'orbit' | 'fly' | 'walk') => {
        setControlMode(mode);
    });

    events.on('camera.toggleControlMode', () => {
        setControlMode(controlMode === 'orbit' ? 'fly' : 'orbit');
    });

    // camera preset views
    events.on('camera.viewFront', () => scene.camera.viewFront());
    events.on('camera.viewBack', () => scene.camera.viewBack());
    events.on('camera.viewLeft', () => scene.camera.viewLeft());
    events.on('camera.viewRight', () => scene.camera.viewRight());
    events.on('camera.viewTop', () => scene.camera.viewTop());
    events.on('camera.viewBottom', () => scene.camera.viewBottom());

    // ---- camera axis step via shortcuts (NumPad) ----
    events.on('camera.headingDecrease', () => scene.camera.adjustHeading(-15));
    events.on('camera.headingIncrease', () => scene.camera.adjustHeading(15));
    events.on('camera.pitchDecrease', () => scene.camera.adjustPitch(-15));
    events.on('camera.pitchIncrease', () => scene.camera.adjustPitch(15));

    // NumPad 5 →reset camera (in addition to Shift+F)
    events.on('camera.resetNumpad', () => events.fire('camera.reset'));

    // ---- camera axis adjustments (heading / pitch) ----
    events.on('camera.adjustHeading', (delta: number) => {
        scene.camera.adjustHeading(delta);
    });

    events.on('camera.adjustPitch', (delta: number) => {
        scene.camera.adjustPitch(delta);
    });

    events.function('camera.getAzimElev', () => {
        const camera = scene.camera;
        return { azim: camera.azim, elev: camera.elevation };
    });

    // camera overlay

    let cameraOverlay = scene.config.camera.overlay;

    const setCameraOverlay = (enabled: boolean) => {
        if (enabled !== cameraOverlay) {
            cameraOverlay = enabled;
            events.fire('camera.overlay', cameraOverlay);
        }
    };

    events.function('camera.overlay', () => {
        return cameraOverlay;
    });

    events.on('camera.setOverlay', (value: boolean) => {
        setCameraOverlay(value);
    });

    events.on('camera.toggleOverlay', () => {
        setCameraOverlay(!events.invoke('camera.overlay'));
    });

    // splat size

    let splatSize = 2;

    const setSplatSize = (value: number) => {
        if (value !== splatSize) {
            splatSize = value;
            events.fire('camera.splatSize', splatSize);
        }
    };

    events.function('camera.splatSize', () => {
        return splatSize;
    });

    events.on('camera.setSplatSize', (value: number) => {
        setSplatSize(value);
    });

    // camera fly speed

    const setFlySpeed = (value: number) => {
        if (value !== scene.camera.flySpeed) {
            scene.camera.flySpeed = value;
            events.fire('camera.flySpeed', value);
        }
    };

    events.function('camera.flySpeed', () => {
        return scene.camera.flySpeed;
    });

    events.on('camera.setFlySpeed', (value: number) => {
        setFlySpeed(value);
    });

    // outline selection

    // SuperSplat's defaults: Tint Selection on, Outline Selection off. With
    // outline off the main splat shaders tint selected gaussians with
    // selectedClr (yellow by default), so the selection reads as a filled
    // highlight instead of a silhouette. The existing toggle still switches
    // to the outline pass when explicitly turned on.
    let outlineSelection = false;

    const setOutlineSelection = (value: boolean) => {
        if (value !== outlineSelection) {
            outlineSelection = value;
            events.fire('view.outlineSelection', outlineSelection);
        }
    };

    events.function('view.outlineSelection', () => {
        return outlineSelection;
    });

    events.on('view.setOutlineSelection', (value: boolean) => {
        setOutlineSelection(value);
    });

    // tint selection (SuperSplat's Tint Selection). Independent from the
    // outline pass: turning it off leaves selected gaussians untinted while an
    // enabled outline can still draw the selection silhouette.
    let selectionColor = true;
    events.function('view.selectionColor', () => selectionColor);
    events.on('view.setSelectionColor', (value: boolean) => {
        if (selectionColor !== value) {
            selectionColor = value;
            events.fire('view.selectionColor', selectionColor);
        }
    });

    // markers only hides the gaussians themselves while the marker overlay is
    // shown (markers off keeps the normal gaussian rendering).
    let markersOnly = false;
    events.function('view.markersOnly', () => markersOnly);
    events.on('view.setMarkersOnly', (value: boolean) => {
        if (markersOnly !== value) {
            markersOnly = value;
            events.fire('view.markersOnly', markersOnly);
        }
    });

    // view spherical harmonic bands

    let viewBands = scene.config.show.shBands;

    const setViewBands = (value: number) => {
        if (value !== viewBands) {
            viewBands = value;
            events.fire('view.bands', viewBands);
        }
    };

    events.function('view.bands', () => {
        return viewBands;
    });

    events.on('view.setBands', (value: number) => {
        setViewBands(value);
    });

    // centers gaussian color toggle
    let centersUseGaussianColor = false;
    events.function('view.centersUseGaussianColor', () => centersUseGaussianColor);
    events.on('view.setCentersUseGaussianColor', (value: boolean) => {
        centersUseGaussianColor = value;
        events.fire('view.centersUseGaussianColor', value);
    });

    // ring marker options (SuperSplat's Rings flyout).
    let ringSize = 4;
    events.function('view.ringSize', () => ringSize);
    events.on('view.setRingSize', (value: number) => {
        const next = Math.max(1, Math.min(50, value));
        if (ringSize !== next) {
            ringSize = next;
            events.fire('view.ringSize', ringSize);
        }
    });

    let ringsUseGaussianColor = true;
    events.function('view.ringsUseGaussianColor', () => ringsUseGaussianColor);
    events.on('view.setRingsUseGaussianColor', (value: boolean) => {
        if (ringsUseGaussianColor !== value) {
            ringsUseGaussianColor = value;
            events.fire('view.ringsUseGaussianColor', ringsUseGaussianColor);
        }
    });

    events.function('camera.getPose', () => {
        // Always return the viewport camera's actual orbit state. The virtual
        // animation camera is a completely separate entity —if the user wants
        // to capture keyframes from the animation camera's perspective, they
        // enter Camera View Mode (Numpad 0) and the viewport position/focalPoint
        // will match the animation camera's actual pose.
        const camera = scene.camera;
        const position = camera.position;
        const focalPoint = camera.focalPoint;
        return {
            position: { x: position.x, y: position.y, z: position.z },
            target: { x: focalPoint.x, y: focalPoint.y, z: focalPoint.z },
            fov: camera.fov
        };
    });

    events.on('camera.setPose', (pose: { position: Vec3, target: Vec3, fov?: number }, speed = 1) => {
        // assign fov before setPose so distance is computed using the new fovFactor
        if (pose.fov !== undefined) {
            // pose-driven fov (timeline playback, fly-to-pose) is not a user
            // preference - suspend capture around the notify and the
            // synchronous ui echo it triggers
            events.fire('preferences.suspend');
            try {
                scene.camera.fov = pose.fov;
                events.fire('camera.fov', pose.fov);
            } finally {
                events.fire('preferences.resume');
            }
        }
        scene.camera.setPose(pose.position, pose.target, speed);
    });

    // Virtual animation camera update: drives the animCameraEntity directly
    // with setLocalPosition + lookAt, bypassing the orbit state machine entirely.
    // This is the output side of the spline →camera pipeline.
    events.on('animCamera.update', (pose: { position: Vec3, target: Vec3, fov?: number }) => {
        const animEntity = scene.animCameraEntity;
        if (!animEntity) return;

        // Guard: skip if position 鈮?target (spline interpolation artifact).
        // The forward vector would be zero-length causing lookAt to produce NaN.
        const pos = pose.position;
        const tgt = pose.target;
        const dx = tgt.x - pos.x;
        const dy = tgt.y - pos.y;
        const dz = tgt.z - pos.z;
        if (dx * dx + dy * dy + dz * dz < 1e-12) return;

        animEntity.setLocalPosition(pos.x, pos.y, pos.z);

        // Use a dynamic up vector to avoid gimbal lock when the forward
        // direction is nearly vertical. PlayCanvas lookAt uses Y-up by default,
        // which causes a 180掳 roll flip when looking straight up/down.
        const forward = new Vec3(dx, dy, dz).normalize();
        const up = Math.abs(forward.y) > 0.99 ? new Vec3(0, 0, 1) : new Vec3(0, 1, 0);
        animEntity.lookAt(tgt.x, tgt.y, tgt.z, up.x, up.y, up.z);

        if (pose.fov !== undefined) {
            animEntity.camera.fov = pose.fov;
            // Also update the viewport camera's fov for consistency with UI
            events.fire('preferences.suspend');
            try {
                scene.camera.fov = pose.fov;
                events.fire('camera.fov', pose.fov);
            } finally {
                events.fire('preferences.resume');
            }
        }
    });

    // Toggle Camera View Mode —syncs the viewport to the animation camera
    // (like Blender's Numpad 0). Exits on user interaction in controllers.ts.
    events.on('camera.toggleViewMode', () => {
        scene.camera.cameraViewMode = !scene.camera.cameraViewMode;
        events.fire('camera.viewModeChanged', scene.camera.cameraViewMode);
    });

    // hack: fire events to initialize UI
    events.fire('camera.fov', scene.camera.fov);
    events.fire('camera.mode', activeMode);
    events.fire('camera.overlay', cameraOverlay);
    events.fire('selection.useDepth', events.invoke('selection.useDepth'));
    events.fire('view.bands', viewBands);
    events.fire('camera.showInfo', showInfo);

    // doc serialization
    events.function('docSerialize.view', () => {
        const packC = (c: Color) => [c.r, c.g, c.b, c.a];
        return {
            bgColor: packC(events.invoke('bgClr')),
            selectedColor: packC(events.invoke('selectedClr')),
            unselectedColor: packC(events.invoke('unselectedClr')),
            lockedColor: packC(events.invoke('lockedClr')),
            shBands: events.invoke('view.bands'),
            centersSize: events.invoke('camera.splatSize'),
            outlineSelection: events.invoke('view.outlineSelection'),
            selectionColor: events.invoke('view.selectionColor'),
            markersOnly: events.invoke('view.markersOnly'),
            ringSize: events.invoke('view.ringSize'),
            ringsUseGaussianColor: events.invoke('view.ringsUseGaussianColor'),
            showGrid: events.invoke('grid.visible'),
            gridPlane: events.invoke('grid.plane'),
            showBound: events.invoke('camera.bound'),
            showBoundDimensions: events.invoke('camera.boundDimensions'),
            showCameraPoses: events.invoke('camera.showPoses'),
            showCameraInfo: events.invoke('camera.showInfo'),
            flySpeed: events.invoke('camera.flySpeed'),
            fovDolly: events.invoke('camera.fovDolly')
        };
    });

    events.function('docDeserialize.view', (docView: any) => {
        events.fire('setBgClr', new Color(docView.bgColor));
        events.fire('setSelectedClr', new Color(docView.selectedColor));
        events.fire('setUnselectedClr', new Color(docView.unselectedColor));
        events.fire('setLockedClr', new Color(docView.lockedColor));
        events.fire('view.setBands', docView.shBands);
        events.fire('camera.setSplatSize', docView.centersSize);
        events.fire('view.setOutlineSelection', docView.outlineSelection);
        events.fire('view.setSelectionColor', docView.selectionColor ?? true);
        events.fire('view.setMarkersOnly', docView.markersOnly ?? false);
        events.fire('view.setRingSize', docView.ringSize ?? 4);
        events.fire('view.setRingsUseGaussianColor', docView.ringsUseGaussianColor ?? true);
        events.fire('grid.setVisible', docView.showGrid);
        events.fire('grid.setPlane', docView.gridPlane ?? 'xz');
        events.fire('camera.setBound', docView.showBound);
        events.fire('camera.setBoundDimensions', docView.showBoundDimensions ?? false);
        events.fire('camera.setShowPoses', docView.showCameraPoses ?? false);
        events.fire('camera.setShowInfo', docView.showCameraInfo ?? false);
        events.fire('camera.setFlySpeed', docView.flySpeed);
        events.fire('camera.setFovDolly', docView.fovDolly ?? false);
    });

    // ---- Color Grade Sidecar Save/Load ----

    // save color grade as .sscg sidecar file
    events.on('grade.save', async () => {
        const splat = selectedSplats()[0];
        if (!splat) return;

        const gradeData = serializeGrade(splat);
        const json = JSON.stringify(gradeData, null, 2);
        const sidecarName = `${splat.filename}.sscg`;
        const blob = new Blob([json], { type: 'application/json' });

        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName: sidecarName,
                    types: [{
                        description: 'Color Grade Sidecar',
                        accept: { 'application/json': ['.sscg'] }
                    }]
                });
                const writable = await handle.createWritable();
                await writable.write(blob);
                await writable.close();
            } catch (error) {
                if (error.name !== 'AbortError') {
                    console.error('Failed to save color grade:', error);
                }
            }
        } else {
            // fallback: download
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = sidecarName;
            a.click();
            URL.revokeObjectURL(url);
        }
    });

    // load color grade from .sscg sidecar file
    events.on('grade.load', async () => {
        const splat = selectedSplats()[0];
        if (!splat) return;

        if (window.showOpenFilePicker) {
            try {
                const [handle] = await window.showOpenFilePicker({
                    types: [{
                        description: 'Color Grade Sidecar',
                        accept: { 'application/json': ['.sscg'] }
                    }],
                    multiple: false
                });
                const file = await handle.getFile();
                const text = await file.text();
                const gradeData = JSON.parse(text);
                deserializeGrade(splat, gradeData);
                events.fire('splat.tintClr', splat);
            } catch (error) {
                if (error.name !== 'AbortError') {
                    console.error('Failed to load color grade:', error);
                }
            }
        } else {
            // fallback: use file input
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.sscg';
            input.onchange = async () => {
                const file = input.files?.[0];
                if (file) {
                    const text = await file.text();
                    const gradeData = JSON.parse(text);
                    deserializeGrade(splat, gradeData);
                    events.fire('splat.tintClr', splat);
                }
            };
            input.click();
        }
    });

    events.function('grade.canSave', () => {
        return selectedSplats().length > 0;
    });

    events.function('grade.canLoad', () => {
        return selectedSplats().length > 0;
    });
};

export { registerEditorEvents, registerCropBoxEvents, registerSurfaceRefineEvents };
