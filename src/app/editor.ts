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
                scene.camera.focus();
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

    events.on('camera.focus', () => {
        // Exit Camera View Mode so focus takes effect on the viewport camera
        scene.camera.cameraViewMode = false;

        // a tool with its own volume (sphere/box selection) frames that instead
        // of the selection bound
        const toolFocus = events.invoke('tool.focus') as { position: Vec3, radius: number } | null;
        if (toolFocus) {
            scene.camera.focus({ focalPoint: toolFocus.position, radius: toolFocus.radius, speed: 1 });
            return;
        }

        const splats = selectedSplats();
        if (splats.length === 0) {
            scene.camera.focus();
            return;
        }
        const splat = splats[0];

        // if selected splats are in a group, use the group's combined center
        const group = scene.groupManager.getForSplat(splat);
        if (group && group.size > 1) {
            const fp = group.focalPoint;
            const br = group.radius;
            scene.camera.focus({
                focalPoint: fp,
                radius: br,
                speed: 1
            });
            return;
        }

        // Focal point = density-weighted center, radius = 密集区半径。
        // 2026-09-20 用户 2000 万点实测 ④：原来用 AABB 半对角线，被远处噪声点撑到 16115，
        // 而密集区只有 153 —— 相机落到 8 km 外，"框显所选"看到的不是完整模型而是一个点。
        scene.camera.focus({
            focalPoint: splat.focalPoint(),
            radius: splat.framingRadius(),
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
            // 2026-09-20 用户 2000 万点实测 ⑤：重置相机应当回到"模型密集区域斜上方 15°"，
            // 而不是固定的"原点 + 初始缩放" —— 对一张跨度 18 km（被噪声点撑开）的扫描件，
            // 那个视角什么都看不到（实测相机停在离模型 13629 处，密集区半径只有 153）。
            // 取景用与 camera.focus() 同一套（密集中心 + 密集半径），仰角 -15°：
            // calcForwardVec 的 y = sin(-elev) > 0 ⇒ 相机在焦点上方 15°、俯视模型。
            const splats = scene.getElementsByType(ElementType.splat) as Splat[];
            const splat = splats[0];
            if (splat) {
                scene.camera.focus({
                    focalPoint: splat.focalPoint(),
                    radius: splat.framingRadius(),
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

        // Re-fit the model into the ortho view, centered on the CURRENT focal
        // point (the point the user is orbiting around —their "focus"), not
        // the raw scene AABB center. Without this the perspective zoom distance
        // carries over into orthoHeight (model looks tiny / off-screen), and the
        // view centers on the wrong point. focus() preserves the axial view just
        // set and only recomputes distance + refocuses on the existing pivot.
        const focusPoint = scene.camera.focalPoint.clone();
        const bound = scene.bound;
        const radius = bound.halfExtents.length();
        scene.camera.focus({
            focalPoint: focusPoint,
            radius: radius > 0 ? radius : 1,
            speed: 0
        });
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
    // Every screen-space gesture (rect / lasso / polygon / 2D brush / click) now runs the
    // same CPU pass: project every splat, keep the ones whose pixel falls inside the 2D
    // region, inside the 左右 / 上下 window, and whose distance along the gesture's view
    // axis lies inside [最近, 最远]. Depth is a percentage of the model's own depth extent;
    // the two screen axes are percentages of the gesture's own box. All three default to
    // the full range, i.e. "穿透整个模型完整选择"; narrowing them carves a box out of it.
    //
    // There is no id pick, no footprint widening and no depth-pass readback any more: the
    // whole test is splat/selection-range.ts, one projection loop per gesture.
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
        // 环模式（rings）下这次手势的**拾取掩码**（V2 的语义：去重的可见 id 就是选中集合）。
        // 存下来后，滑块重切时沿用它 —— 否则每一次推杆都会用解析穿透掩码覆盖拾取结果，
        // "只选表面"会静默变回整段穿透（审计 selection.md 第 1 条）。
        ringPick: Uint8Array | null;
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
        const cameraPosition = camera.mainCamera.getPosition();
        const viewDir = camera.mainCamera.getRotation().transformVector(Vec3.FORWARD, new Vec3());
        return {
            viewProjection: viewProjection.data,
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

    // one entry's hit mask for the current range (O2: 直接产掩码，不再产 IndexRanges)。
    // `entry.hit` 是复用缓冲，`entry.managed` 是"被本算子接管的行"（只增不减）——
    // selectRange* 在写掩码的同一趟里顺手置位，所以这里不需要额外再扫一遍。
    const rangeMask = (gesture: RangeGesture, entry: RangeEntry): Uint8Array => {
        // 环模式：沿用这次手势的拾取掩码。以前这里会重算解析穿透掩码，于是任何一次推杆都把
        // "只选表面"悄悄翻回整段穿透（审计 selection.md 第 1 条）。
        if (entry.ringPick) {
            const pick = entry.ringPick;
            const managed = entry.managed;
            for (let i = 0; i < pick.length; i++) {
                if (pick[i] !== 0) managed[i] = 1;
            }
            return pick;
        }
        return entry.cache ?
            selectRangeFromCache(entry.splat, gesture.region, rangeView(gesture, entry), entry.cache, entry.hit, entry.managed) :
            selectRange(entry.splat, gesture.region, rangeView(gesture, entry), null, entry.hit, entry.managed);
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

            // 环模式：**只选"表面能碰到的部分"** —— 对齐 V2 / SuperSplat 的 selection depth 语义：
            // 渲染一次深度 pass（每像素最前表面），只保留落在那层表面前后极薄一带里的高斯。
            // 用的就是 V3 3.8.0 删掉的 selection-band（已从 git 恢复），不是那个没调通的 id 拾取。
            // EXACTLY V2 2.5.34's rings-mode logic (SplatRoomV2-5/src/editor.ts:812):
            //   scene.camera.pickPrep(splat, op);
            //   const pick = await scene.camera.pickRect(x, y, w, h);
            //   events.fire('edit.add', new SelectOp(splat, op, new Set(pick)));
            // The id pass records the front-most splat per pixel; the de-duplicated ids ARE the
            // selection. No intersection with the analytic mask and no fallback - those were mine and
            // were exactly what made it "sometimes nothing, sometimes only a few".
            let ringPickMask: Uint8Array | null = null;
            if (events.invoke('camera.mode') === 'rings') {
                scene.camera.pickPrep(splat, opKind);
                const pick = await phase('ringsPick', () => scene.camera.pickRect(
                    bounds.x0 / pose.width,
                    bounds.y0 / pose.height,
                    (bounds.x1 - bounds.x0) / pose.width,
                    (bounds.y1 - bounds.y0) / pose.height
                ));
                const picked = new Set<number>();
                for (let i = 0; i < pick.length; i++) {
                    picked.add(pick[i]);
                }
                // 逐位等价于原来的 `for i < numSplats: hit[i] = picked.has(i) ? 255 : 0`，
                // 但只遍历拾取结果（≤ 画布像素数）而不是 2000 万个点 —— 20M 上后者本身就是一段
                // 秒级的主线程占用。越界 id 在原实现里本来就被忽略（循环上界是 numSplats），
                // 这里用同样的判断保持等价。
                await phase('ringsMask', () => {
                    hit.fill(0);
                    for (const id of picked) {
                        if (Number.isInteger(id) && id >= 0 && id < numSplats) {
                            hit[id] = 255;
                            managed[id] = 1;
                        }
                    }
                });
                console.log(`[v3] rings pick (V2 logic): ${picked.size} visible ids`);
                // 记下来给滑块重切用（见 rangeMask）：不清空的话，下一次推杆会用解析穿透掩码
                // 覆盖掉这次拾取，"只选表面"就静默失效了
                ringPickMask = hit;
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
                preMask,
                hit,
                managed,
                opKind
            });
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
                rangePending = false;
                if (!gesture) {
                    continue;
                }
                deferBounds(gesture.entries.map(entry => entry.splat));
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
            editHistory.add(new DeleteSelectionOp(splat));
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

    // 默认开启：选中高亮是"选择可见"的前提。此前默认 false 会导致
    // 框选/球刷在数据层生效（状态栏计数正确）但画面上毫无反馈，
    // 用户感知为"选择工具无法选中"。
    let outlineSelection = true;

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
    events.fire('camera.overlay', cameraOverlay);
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
