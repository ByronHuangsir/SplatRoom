import { ZipFileSystem, ZipReadFileSystem } from '@playcanvas/splat-transform';

import { recentFiles } from './recent-files';
import { AnimationController } from '../animation/animation-controller';
import type { AudioDocData } from '../audio/audio-manager';
import { Events } from '../core/events';
import { BrowserFileSystem, BlobReadSource } from '../io/index';
import { ElementType } from '../scene/element';
import { Scene } from '../scene/scene';
import { Splat } from '../splat/splat';
import { writeSplatFile } from '../splat/splat-serialize';
import { Transform } from '../transform/transform';
import { i18n } from '../ui/localization';

// ts compiler and vscode find this type, but eslint does not
type FilePickerAcceptType = unknown;

const SuperFileType: FilePickerAcceptType[] = [{
    description: 'SplatRoom document',
    accept: {
        'application/x-splatroom': ['.ssproj']
    }
}];

type FileSelectorCallback = (fileList: File) => void;

// helper class to show a file selector dialog.
// used when showOpenFilePicker is not available.
class FileSelector {
    show: (callbackFunc: FileSelectorCallback) => void;

    constructor() {
        const fileSelector = document.createElement('input');
        fileSelector.setAttribute('id', 'document-file-selector');
        fileSelector.setAttribute('type', 'file');
        fileSelector.setAttribute('accept', '.ssproj');
        fileSelector.setAttribute('multiple', 'false');

        document.body.append(fileSelector);

        let callbackFunc: FileSelectorCallback = null;

        fileSelector.addEventListener('change', () => {
            callbackFunc(fileSelector.files[0]);
            // 重置 value：否则再次选择同一文件不会触发 change
            fileSelector.value = '';
        });

        fileSelector.addEventListener('cancel', () => {
            callbackFunc(null);
        });

        this.show = (func: FileSelectorCallback) => {
            callbackFunc = func;
            fileSelector.click();
        };
    }
}

const registerDocEvents = (scene: Scene, events: Events) => {
    // construct the file selector
    const fileSelector = window.showOpenFilePicker ? null : new FileSelector();

    // this file handle is updated as the current document is loaded and saved
    let documentFileHandle: FileSystemFileHandle = null;

    // ---- Autosave / default local autosave ----
    //
    // Every meaningful edit schedules a quiet save. If the current project has
    // an open .ssproj handle we write back to it; unsaved projects use an OPFS
    // default autosave file that can be recovered on the next launch.
    const AUTOSAVE_DEBOUNCE_MS = 2000;
    // Upper bound for the measured-save-duration backoff. The idle delay is
    // adaptive: the larger / slower the project, the longer the user must be
    // idle before the next autosave starts.
    const AUTOSAVE_MAX_IDLE_MS = 120000;
    const AUTOSAVE_DIR = 'autosave';
    const AUTOSAVE_FILE = 'default.ssproj';

    let isLoading = false;
    let autosaveRevision = 0;
    let lastAutosaveRevision = 0;
    let lastSavedRevision = 0;
    let autosavePendingSince = 0;
    let autosaveTimer: number | null = null;
    let autosaveRunning = false;
    let autosaveEnabled = true;
    let lastSaveDurationMs = 0;
    let busyOperations = 0;
    let autosaveCheckDone = false;
    let saveTail: Promise<void> = Promise.resolve();

    // Serializes writes from manual save and autosave so two writers can never
    // open createWritable() on the same file at once.
    const withSaveLock = <T>(fn: () => Promise<T> | T): Promise<T> => {
        const run = saveTail.then(fn, fn);
        saveTail = run.then((): void => undefined, (): void => undefined);
        return run;
    };

    const clearAutosaveTimer = () => {
        if (autosaveTimer !== null) {
            window.clearTimeout(autosaveTimer);
            autosaveTimer = null;
        }
    };

    const resetAutosaveTracking = () => {
        clearAutosaveTimer();
        autosaveRevision = 0;
        lastAutosaveRevision = 0;
        lastSavedRevision = 0;
        autosavePendingSince = 0;
        lastSaveDurationMs = 0;
    };

    const getAutosaveRoot = async (): Promise<FileSystemDirectoryHandle | null> => {
        const storage = navigator.storage as StorageManager & {
            getDirectory?: () => Promise<FileSystemDirectoryHandle>;
        };
        if (typeof storage?.getDirectory !== 'function') {
            return null;
        }
        try {
            return await storage.getDirectory();
        } catch (e) {
            console.warn('[doc.autosave] OPFS unavailable:', e);
            return null;
        }
    };

    const getAutosaveDir = async (create: boolean): Promise<FileSystemDirectoryHandle | null> => {
        const root = await getAutosaveRoot();
        if (!root) return null;
        try {
            return await root.getDirectoryHandle(AUTOSAVE_DIR, { create });
        } catch (e) {
            if (!create && (e as DOMException)?.name === 'NotFoundError') {
                return null;
            }
            console.warn('[doc.autosave] failed to open autosave folder:', e);
            return null;
        }
    };

    const getAutosaveFileHandle = async (create: boolean): Promise<FileSystemFileHandle | null> => {
        const dir = await getAutosaveDir(create);
        if (!dir) return null;
        try {
            return await dir.getFileHandle(AUTOSAVE_FILE, { create });
        } catch (e) {
            if (!create && (e as DOMException)?.name === 'NotFoundError') {
                return null;
            }
            console.warn('[doc.autosave] failed to open autosave file:', e);
            return null;
        }
    };

    const removeDefaultAutosave = async () => {
        const dir = await getAutosaveDir(false);
        if (!dir) return;
        try {
            await dir.removeEntry(AUTOSAVE_FILE);
        } catch (e) {
            if ((e as DOMException)?.name !== 'NotFoundError') {
                console.warn('[doc.autosave] failed to remove default autosave:', e);
            }
        }
    };

    // Best-effort read-write permission request for a file chosen by the user.
    // Auto-save can only write back when this permission is granted; if it is
    // declined the project still opens, and autosave falls back to the private
    // default file.
    const ensureWritePermission = async (handle: FileSystemFileHandle): Promise<boolean> => {
        try {
            if (typeof handle.queryPermission === 'function' &&
                await handle.queryPermission({ mode: 'readwrite' }) === 'granted') {
                return true;
            }
            if (typeof handle.requestPermission === 'function') {
                return await handle.requestPermission({ mode: 'readwrite' }) === 'granted';
            }
        } catch {
            // Permission prompts can be dismissed; opening must still succeed.
        }
        return false;
    };

    // show the user a reset confirmation popup
    const getResetConfirmation = async () => {
        const result = await events.invoke('showPopup', {
            type: 'yesno',
            header: i18n.t('doc.reset'),
            message: i18n.t(events.invoke('scene.dirty') ? 'doc.unsaved-message' : 'doc.reset-message')
        });

        if (result.action !== 'yes') {
            return false;
        }

        return true;
    };

    // reset the scene
    const resetScene = () => {
        events.fire('scene.clear');
        events.fire('camera.reset');
        events.fire('doc.setName', null);
        documentFileHandle = null;
    };

    // load the document from the given file. Returns true only on success:
    // a failed load leaves the scene reset but must NOT bind the file handle,
    // otherwise a subsequent Ctrl+S would overwrite the user's original file
    // with the empty scene.
    const loadDocumentInternal = async (file: Blob): Promise<boolean> => {
        isLoading = true;
        clearAutosaveTimer();
        autosavePendingSince = 0;
        events.fire('startSpinner');

        // Create streaming ZIP reader from the file
        const blobSource = new BlobReadSource(file);
        const zipFs = new ZipReadFileSystem(blobSource);

        try {
            // the document's view settings are applied through the same events
            // as user changes - suspend preference capture so they don't
            // overwrite the user's stored preferences. resumed in the finally
            // below so a failed load can't leave capture suspended.
            events.fire('preferences.suspend');

            // reset the scene
            resetScene();

            // read document.json via streaming (only reads what's needed)
            const docSource = await zipFs.createSource('document.json');
            const docData = await docSource.read().readAll();
            docSource.close();
            const document = JSON.parse(new TextDecoder().decode(docData));

            // run through each splat and load it
            let loadedSplats = 0;
            for (let i = 0; i < document.splats.length; ++i) {
                const filename = `splat_${i}.ply`;
                const splatSettings = document.splats[i];

                // load splat directly from the zip filesystem (streams on-demand)
                // skipReorder=true because ssproj PLY files are already in morton order
                // One retry: GPU fenceSync readbacks (WebGL clientWaitSync) can fail
                // transiently under load on some drivers; a single immediate retry
                // recovers most of those without losing the whole document.
                let splat: Splat | null = null;
                const MISSING_PLY = 'Entry not found';
                try {
                    splat = await scene.assetLoader.load(filename, zipFs, false, true);
                } catch (firstErr) {
                    const firstMsg = (firstErr as Error)?.message ?? String(firstErr);
                    // A splat whose gaussians were all deleted has no PLY in
                    // the archive — skip silently instead of retrying + logging
                    // errors on every document open.
                    if (firstMsg.includes(MISSING_PLY)) {
                        continue;
                    }
                    console.warn(`[doc.load] splat ${i} load failed (${firstMsg}), retrying once`);
                    try {
                        splat = await scene.assetLoader.load(filename, zipFs, false, true);
                    } catch (secondErr) {
                        // A single splat failing must not abort the whole
                        // document — skip it and continue with the rest.
                        console.error(`[doc.load] splat ${i} load failed after retry:`, secondErr);
                        continue;
                    }
                }

                await scene.add(splat);
                loadedSplats++;

                splat.docDeserialize(splatSettings);
            }

            // 文档里记着 splat、但一个都没加载出来 ⇒ **必须报失败**。
            // 否则：空场景 + 报成功 + 调用方绑定文件句柄 + 名字设上；接着用户按 Ctrl+S，
            // 那份空文档就覆盖掉了原档案 —— 正是本文件上面那条注释想防的事。
            // 走到这里的现实路径：所有高斯都被删掉后保存（`writeSplatFile` 在没有可导出的行时
            // 不写任何 PLY 条目），于是打开时每个 splat 都落到上面的 `MISSING_PLY` 静默跳过。
            if (document.splats.length > 0 && loadedSplats === 0) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('doc.load-failed'),
                    message: `'${document.splats.length} 个 splat 的 PLY 都没能在档案里找到（通常是"高斯全部被删除后保存"留下的空文档）'`
                });
                return false;
            }

            // FIXME: trigger scene bound calc in a better way
            const tmp = scene.bound;
            if (tmp === null) {
                console.error('this should never fire');
            }

            events.invoke('docDeserialize.timeline', document.timeline);
            events.invoke('docDeserialize.poseSets', document.poseSets, document.camera?.fov);
            events.invoke('docDeserialize.tracks', document.tracks);
            events.invoke('docDeserialize.view', document.view);
            events.invoke('docDeserialize.effects', document.effects);
            scene.camera.docDeserialize(document.camera);

            // Timeline audio clips. Audio bytes live in the archive as
            // audio_N.bin; document.json only carries the placement metadata.
            const audioFiles: AudioDocData['files'] = [];
            for (const clip of Array.isArray(document.audio) ? document.audio : []) {
                if (!clip?.file) continue;
                try {
                    const source = await zipFs.createSource(clip.file);
                    const data = await source.read().readAll();
                    source.close();
                    audioFiles.push({ filename: clip.file, data });
                } catch (e) {
                    console.warn(`[doc.load] audio asset missing: ${clip.file}`, e);
                }
            }
            await events.invoke('docDeserialize.audio', {
                clips: Array.isArray(document.audio) ? document.audio : [],
                files: audioFiles
            });

            // External colour LUT, if this project has one. Older projects
            // have no colorLut field and simply keep the identity state.
            let colorLutText: string | null = null;
            if (document.colorLut?.file) {
                try {
                    const source = await zipFs.createSource(document.colorLut.file);
                    const data = await source.read().readAll();
                    source.close();
                    colorLutText = new TextDecoder().decode(data);
                } catch (e) {
                    console.warn(`[doc.load] LUT asset missing: ${document.colorLut.file}`, e);
                }
            }
            await events.invoke('docDeserialize.colorLut', document.colorLut ?? null, colorLutText);

            // refresh the pivot to reflect the loaded transform
            const currentSelection = events.invoke('selection');
            if (currentSelection) {
                const pivot = events.invoke('pivot');
                const transform = new Transform();
                const pivotOrigin = events.invoke('pivot.origin');
                currentSelection.getPivot(pivotOrigin, false, transform);
                pivot.place(transform);
            }

            return true;
        } catch (error) {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('doc.load-failed'),
                message: `'${error.message ?? error}'`
            });
            return false;
        } finally {
            // fire events before cleanup so a throwing close can't leave
            // preference capture suspended or the spinner running
            events.fire('preferences.resume');
            events.fire('stopSpinner');

            // Clean up resources
            zipFs.close();
            isLoading = false;
            resetAutosaveTracking();
        }
    };

    // Loading is serialized with saves. This both prevents an in-flight
    // autosave from touching the GPU/LOD state while a new scene is being
    // assembled and avoids two doc writers competing for the same handle.
    const loadDocument = (file: Blob): Promise<boolean> => {
        clearAutosaveTimer();
        return withSaveLock(() => loadDocumentInternal(file));
    };

    // 返回是否保存成功：失败时绝不能推进已保存修订号，否则会清空脏标记
    // （scene.dirty），导致 Electron 关闭确认被绕过、未保存修改静默丢失。
    const saveDocument = async (options: { stream?: FileSystemWritableFileStream, filename?: string, silent?: boolean }): Promise<boolean> => {
        const saveStartedAt = performance.now();
        const silent = options.silent === true;
        if (!silent) {
            events.fire('startSpinner');
        }

        // 2026-10-20 审查修复（P0-4）：保存**必须**在全分辨率上做（与 scene.write 同一理由）。
        // 保存写的是 `splat.splatData`（当前绑定的数据），代理层在绑时会把 10%~35% 的抽稀数据
        // 且丢掉全部 SH 列写进 .ssproj / 导出包 —— 静默数据丢失。
        await events.invoke('lod.restoreFullResolution');
        events.invoke('lod.pin');

        // 保存过程里创建的写入器：失败时必须在 catch 里收尾（下面解释为什么），所以放在 try 外面
        let saveWriter: { abort?: () => Promise<void> } | null = null;
        let saveZipFs: { abort?: () => Promise<void> } | null = null;

        try {
            const splats = events.invoke('scene.allSplats') as Splat[];
            const audio = events.invoke('docSerialize.audio') as AudioDocData;
            const colorLut = events.invoke('docSerialize.colorLut') as {
                meta: any;
                file: { filename: string, data: Uint8Array } | null;
            };

            const document = {
                version: 1,
                camera: scene.camera.docSerialize(),
                view: events.invoke('docSerialize.view'),
                poseSets: events.invoke('docSerialize.poseSets'),
                tracks: events.invoke('docSerialize.tracks'),
                timeline: events.invoke('docSerialize.timeline'),
                effects: events.invoke('docSerialize.effects'),
                audio: audio.clips,
                colorLut: colorLut?.meta ?? null,
                splats: splats.map(s => s.docSerialize())
            };

            const serializeSettings = {
                // even though we support saving selection state, we disable that for now
                // because including a uint8 array in the document PLY results in slow loading
                // path.
                keepStateData: false,
                keepWorldTransform: true,
                keepColorTint: true
            };

            // Create browser filesystem and zip filesystem
            const browserFs = new BrowserFileSystem(options.filename, options.stream);
            const browserWriter = await browserFs.createWriter(options.filename);
            const zipFs = new ZipFileSystem(browserWriter);
            saveWriter = browserWriter as unknown as { abort?: () => Promise<void> };
            saveZipFs = zipFs as unknown as { abort?: () => Promise<void> };

            // Write document.json
            const docWriter = await zipFs.createWriter('document.json');
            await docWriter.write(new TextEncoder().encode(JSON.stringify(document)));
            await docWriter.close();

            // Write each splat as PLY
            for (let i = 0; i < splats.length; ++i) {
                await writeSplatFile([splats[i]], serializeSettings, 'ply', `splat_${i}.ply`, {}, zipFs);
            }

            // Write timeline audio assets (raw compressed bytes; see audio-manager).
            for (const file of audio.files) {
                const writer = await zipFs.createWriter(file.filename);
                await writer.write(file.data);
                await writer.close();
            }

            // Write the external colour LUT (original .cube text).
            if (colorLut?.file) {
                const writer = await zipFs.createWriter(colorLut.file.filename);
                await writer.write(colorLut.file.data);
                await writer.close();
            }

            // Close zip (also closes underlying browser writer)
            await zipFs.close();
            return true;
        } catch (error) {
            // NOTE: createWritable() replaces the file on disk as soon as
            // writing starts, so a failure here means the previous .ssproj is
            // already gone — warn the user explicitly.
            //
            // **收尾写入器**：原来失败路径只是弹窗，那条 `FileSystemWritableFileStream` 既不 close
            // 也不 abort ⇒ 文件句柄的写入槽位一直被占着，而弹窗恰恰在邀请用户"再存一次"，
            // 重试的 `createWritable()` 可能直接抛 `NoModificationAllowedError`（要重启应用才好）。
            // 下面两步都是 best-effort：`abort()` 会释放流锁，抛了也吞掉（本来就在失败路径上）。
            try {
                if (saveZipFs && typeof saveZipFs.abort === 'function') {
                    await saveZipFs.abort();
                } else if (saveWriter && typeof saveWriter.abort === 'function') {
                    // 上游的 ZipFileSystem 没有 abort()：直接中止底层写入器，目的只是释放流锁。
                    // zip 的中央目录没写完，这份档案本来就已损坏（弹窗里已经这么写了）。
                    await saveWriter.abort();
                }
            } catch (abortErr) {
                console.warn('[doc.save] 失败后收尾写入器出错（忽略）：', abortErr);
            }

            const permissionDenied = error instanceof Error && error.name === 'NotAllowedError';
            if (silent) {
                console.error('[doc.autosave] silent save failed:', error);
                return false;
            }
            const message = permissionDenied ?
                i18n.t('doc.save-permission-denied') :
                `'${error.message ?? error}'\n\n${i18n.t('doc.save-file-corrupted')}`;
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('doc.save-failed'),
                message
            });
            return false;
        } finally {
            events.invoke('lod.unpin');
            if (!silent) {
                events.fire('stopSpinner');
            }
            // Feeds the adaptive autosave idle delay (and is intentionally
            // shared by manual saves too).
            lastSaveDurationMs = performance.now() - saveStartedAt;
        }
    };

    // ---- Autosave scheduling ----

    const getAutosaveIdleMs = () => {
        const splats = events.invoke('scene.allSplats') as Splat[];
        let rows = 0;
        if (Array.isArray(splats)) {
            for (const splat of splats) {
                rows += splat?.splatData?.numSplats ?? 0;
            }
        }

        // Base idle delay scales with the amount of serializable geometry.
        // Metadata, audio and LUT are small compared with the splat payload.
        let base = AUTOSAVE_DEBOUNCE_MS;
        if (rows > 10_000_000) base = 60000;
        else if (rows > 3_000_000) base = 30000;
        else if (rows > 1_000_000) base = 15000;
        else if (rows > 500_000) base = 8000;
        else if (rows > 250_000) base = 5000;

        // Save once per idle phase; when saving is expensive, require an idle
        // period at least twice as long as the previous save so slow machines
        // do not spend most of their time re-saving.
        const measured = lastSaveDurationMs > 0 ?
            Math.min(AUTOSAVE_MAX_IDLE_MS, lastSaveDurationMs * 2) : 0;
        return Math.max(base, measured);
    };

    const scheduleAutosave = () => {
        if (isLoading) return;
        if (!autosaveEnabled) {
            clearAutosaveTimer();
            return;
        }
        if (autosavePendingSince === 0) {
            autosavePendingSince = performance.now();
        }
        clearAutosaveTimer();
        if (autosaveRunning) return;

        // Do not force a save during a long uninterrupted interaction. Idle
        // debounce is what defines the cadence (no mid-drag heavy writes).
        autosaveTimer = window.setTimeout(() => {
            autosaveTimer = null;
            void runAutosave();
        }, getAutosaveIdleMs());
    };

    // Persisted user preference (see src/core/preferences.ts). Disabling stops
    // future automatic writes immediately and leaves manual saving untouched.
    // existing change history is kept so re-enabling can catch up.
    const setAutosaveEnabled = (value: boolean) => {
        const next = value === true;
        if (autosaveEnabled === next) return;
        autosaveEnabled = next;
        events.fire('doc.autosaveEnabled', autosaveEnabled);
        if (!autosaveEnabled) {
            clearAutosaveTimer();
            return;
        }
        if (!isLoading && autosaveRevision > lastAutosaveRevision) {
            scheduleAutosave();
        }
    };

    const noteDocumentChange = () => {
        if (isLoading) return;
        autosaveRevision++;
        scheduleAutosave();
    };

    const runAutosave = async () => {
        if (isLoading || autosavePendingSince === 0) return;
        if (autosaveRevision === lastAutosaveRevision) {
            autosavePendingSince = 0;
            return;
        }
        // Camera inertia/orbit and timeline playback make a multi-second save
        // especially noticeable; wait until they stop.
        if (busyOperations > 0 || scene.camera.userDragging || (events.invoke('timeline.playing') as boolean)) {
            scheduleAutosave();
            return;
        }

        let saved = false;
        let wroteCurrentFile = false;
        let savedRevision = autosaveRevision;

        autosaveRunning = true;
        try {
            await withSaveLock(async () => {
                if (isLoading) return;
                if (autosaveRevision === lastAutosaveRevision) {
                    autosavePendingSince = 0;
                    return;
                }

                savedRevision = autosaveRevision;
                const current = documentFileHandle;

                if (current) {
                    let writable = true;
                    if (typeof current.queryPermission === 'function') {
                        try {
                            writable = (await current.queryPermission({ mode: 'readwrite' })) === 'granted';
                        } catch {
                            writable = false;
                        }
                    }
                    if (writable) {
                        try {
                            const stream = await current.createWritable();
                            const ok = await saveDocument({ stream, silent: true });
                            if (ok) {
                                saved = true;
                                wroteCurrentFile = true;
                            }
                        } catch (error) {
                            console.warn('[doc.autosave] current project write failed, falling back to local autosave:', error);
                        }
                    }
                }

                if (!saved) {
                    const handle = await getAutosaveFileHandle(true);
                    if (handle) {
                        try {
                            const stream = await handle.createWritable();
                            const ok = await saveDocument({ stream, silent: true });
                            if (ok) {
                                saved = true;
                            }
                        } catch (error) {
                            console.warn('[doc.autosave] default local autosave write failed:', error);
                        }
                    }
                }

                if (saved) {
                    lastAutosaveRevision = Math.max(lastAutosaveRevision, savedRevision);
                }
            });
        } finally {
            autosaveRunning = false;
        }

        if (!saved) {
            // Don't spin forever on a permanently unavailable storage backend;
            // retry only when the user changes the document again.
            console.warn('[doc.autosave] save failed; waiting for the next document change');
            return;
        }

        if (wroteCurrentFile) {
            // A named/current project write is a real save. A write to the
            // private recovery file is not: it must not make close prompts go
            // away for a project the user never saved.
            lastSavedRevision = Math.max(lastSavedRevision, savedRevision);
        }
        // A current-project autosave is a real save: clear the unsaved-changes
        // marker, but only if no newer edit arrived while the archive was being
        // written.
        if (wroteCurrentFile && savedRevision === autosaveRevision) {
            events.fire('doc.saved');
        }

        if (autosaveRevision > lastAutosaveRevision) {
            scheduleAutosave();
        } else {
            autosavePendingSince = 0;
        }
    };

    const documentAffectsAutosave = (op: any): boolean => {
        if (!op) return true;
        if (op.selectionOnly === true) return false;
        if (Array.isArray(op.ops)) {
            return op.ops.some(documentAffectsAutosave);
        }
        return true;
    };

    // ---- Default local autosave recovery ----

    const checkAutosaveAtStartup = async (): Promise<boolean> => {
        if (autosaveCheckDone) return false;
        autosaveCheckDone = true;

        if (!events.invoke('scene.empty')) {
            return false;
        }

        const handle = await getAutosaveFileHandle(false);
        if (!handle) return false;

        let file: File;
        try {
            file = await handle.getFile();
        } catch (e) {
            console.warn('[doc.autosave] cannot read default autosave:', e);
            return false;
        }
        if (!file || file.size === 0) {
            await removeDefaultAutosave();
            return false;
        }

        const modified = file.lastModified ? new Date(file.lastModified).toLocaleString() : '';
        const result = await events.invoke('showPopup', {
            type: 'yesno',
            header: i18n.t('doc.autosave-restore-header'),
            message: i18n.t('doc.autosave-restore-message', { time: modified }),
            buttons: [
                { label: i18n.t('doc.autosave-restore'), action: 'restore' },
                { label: i18n.t('doc.autosave-discard'), action: 'discard' }
            ]
        });

        if (result?.action === 'restore') {
            const ok = await loadDocument(file);
            if (ok) {
                documentFileHandle = null;
                events.fire('doc.setName', i18n.t('doc.autosave-name'));
                return true;
            }
        } else if (result?.action === 'discard') {
            await removeDefaultAutosave();
        }
        return false;
    };

    // handle user requesting a new document
    events.function('doc.new', async () => {
        if (!await getResetConfirmation()) {
            return false;
        }
        return withSaveLock(() => {
            clearAutosaveTimer();
            isLoading = true;
            try {
                resetScene();
                // new documents start from the user's stored preferences rather than
                // whatever view state the previous document left behind
                events.fire('preferences.apply');
            } finally {
                isLoading = false;
                resetAutosaveTracking();
            }
            return true;
        });
    });

    // handle document file being dropped
    // NOTE: on chrome it's possible to get the FileSystemFileHandle from the DataTransferItem
    // (which would result in more seamless user experience), but this is not yet supported in
    // other browsers.
    events.function('doc.load', async (file: File | ArrayBuffer, handle?: FileSystemFileHandle) => {
        if (!events.invoke('scene.empty') && !await getResetConfirmation()) {
            return false;
        }

        // URL-only loads arrive as an ArrayBuffer (see file-handler); the zip
        // reader needs a Blob.
        const blob = file instanceof ArrayBuffer ? new Blob([file]) : file;

        if (handle) {
            await ensureWritePermission(handle);
        }

        const ok = await loadDocument(blob);
        if (!ok) return false;

        events.fire('doc.setName', file instanceof ArrayBuffer ? 'scene.ssproj' : file.name);

        if (handle) {
            documentFileHandle = handle;
            recentFiles.add(handle);
        }
    });

    events.function('doc.open', async () => {
        if (!events.invoke('scene.empty') && !await getResetConfirmation()) {
            return false;
        }

        if (fileSelector) {
            fileSelector.show(async (file?: File) => {
                if (file) {
                    await loadDocument(file);
                }
            });
        } else {
            try {
                const fileHandles = await window.showOpenFilePicker({
                    id: 'SplatRoomDocumentOpen',
                    multiple: false,
                    types: SuperFileType
                });

                if (fileHandles?.length === 1) {
                    const fileHandle = fileHandles[0];

                    await ensureWritePermission(fileHandle);

                    // only bind the file handle when the load actually
                    // succeeded (a failed load must not let Ctrl+S overwrite
                    // the original file with the empty scene)
                    const ok = await loadDocument(await fileHandle.getFile());
                    if (!ok) return;

                    // store file handle for subsequent saves
                    documentFileHandle = fileHandle;
                    events.fire('doc.setName', fileHandle.name);
                    recentFiles.add(fileHandle);
                }
            } catch (error) {
                if (error.name !== 'AbortError') {
                    console.error(error);
                }
            }
        }
    });

    events.function('doc.openRecent', async (fileHandle: FileSystemFileHandle) => {
        if (!events.invoke('scene.empty') && !await getResetConfirmation()) {
            return false;
        }

        try {
            if (await fileHandle.queryPermission({ mode: 'read' }) !== 'granted') {
                if (await fileHandle.requestPermission({ mode: 'read' }) !== 'granted') {
                    return false;
                }
            }
            await ensureWritePermission(fileHandle);

            const ok = await loadDocument(await fileHandle.getFile());
            if (!ok) return;

            // store file handle for subsequent saves
            documentFileHandle = fileHandle;
            events.fire('doc.setName', fileHandle.name);
            recentFiles.add(fileHandle);
        } catch (error) {
            if (error.name !== 'AbortError') {
                console.error(error);
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('popup.error-loading'),
                    message: `${error.message ?? error}`
                });
            }
        }
    });

    const showManualSaveError = async (error: any) => {
        if (error?.name === 'AbortError') return;
        // NotAllowedError (permission revoked) must not be silent: the user
        // believes the save worked and may close the window, losing the
        // document.
        if (error?.name === 'NotAllowedError') {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('doc.save-failed'),
                message: i18n.t('doc.save-permission-denied')
            });
        } else {
            console.error(error);
        }
    };

    const finishManualSave = async (savedRevision: number, newHandle?: FileSystemFileHandle) => {
        if (newHandle) {
            documentFileHandle = newHandle;
            events.fire('doc.setName', newHandle.name);
            recentFiles.add(newHandle);
        }

        lastAutosaveRevision = Math.max(lastAutosaveRevision, savedRevision);
        lastSavedRevision = Math.max(lastSavedRevision, savedRevision);
        if (savedRevision === autosaveRevision) {
            clearAutosaveTimer();
            autosavePendingSince = 0;
            events.fire('doc.saved');
        } else {
            // Edits arrived while the archive was being written. Keep them
            // dirty and let autosave catch up instead of wrongly clearing the
            // unsaved marker.
            scheduleAutosave();
        }

        // A bound project is now safely on disk. Drop the private recovery
        // copy so the next launch does not offer an older duplicate.
        if (documentFileHandle) {
            await removeDefaultAutosave();
        }
    };

    const saveAsImpl = async (): Promise<boolean> => {
        if (window.showSaveFilePicker) {
            let handle: FileSystemFileHandle;
            try {
                handle = await window.showSaveFilePicker({
                    id: 'SplatRoomDocumentSave',
                    types: SuperFileType,
                    suggestedName: 'scene.ssproj'
                });
            } catch (error) {
                await showManualSaveError(error);
                return false;
            }
            if (!handle) return false;

            return withSaveLock(async () => {
                const savedRevision = autosaveRevision;
                try {
                    const ok = await saveDocument({ stream: await handle.createWritable() });
                    if (ok) {
                        await finishManualSave(savedRevision, handle);
                    }
                    return ok;
                } catch (error) {
                    await showManualSaveError(error);
                    return false;
                }
            });
        }

        // Browser fallback (no File System Access API). This produces a
        // download and therefore cannot become the handle used by autosave.
        return withSaveLock(async () => {
            const savedRevision = autosaveRevision;
            try {
                const ok = await saveDocument({ filename: 'scene.ssproj' });
                if (ok) {
                    await finishManualSave(savedRevision);
                }
                return ok;
            } catch (error) {
                await showManualSaveError(error);
                return false;
            }
        });
    };

    const saveToCurrentHandle = (): Promise<boolean> => {
        return withSaveLock(async () => {
            const handle = documentFileHandle;
            if (!handle) return false;
            const savedRevision = autosaveRevision;
            try {
                const ok = await saveDocument({ stream: await handle.createWritable() });
                if (ok) {
                    await finishManualSave(savedRevision);
                }
                return ok;
            } catch (error) {
                await showManualSaveError(error);
                return false;
            }
        });
    };

    events.function('doc.save', () => {
        // If there is no bound file, open the picker immediately while the
        // click still carries transient user activation. The actual write is
        // queued behind any in-flight autosave.
        if (!documentFileHandle) {
            return saveAsImpl();
        }
        return saveToCurrentHandle();
    });

    events.function('doc.saveAs', () => {
        return saveAsImpl();
    });

    // Auto-save user preference. The settings panel and the preferences store
    // both drive this through the same event.
    events.function('doc.autosaveEnabled', () => autosaveEnabled);
    events.on('doc.setAutosave', setAutosaveEnabled);
    // Unsaved-changes predicate: revision advances for every serialized
    // change (including imports, effects, audio, LUT and timeline settings)
    // but not for transient selection gestures. A named save advances
    // lastSavedRevision; the private recovery write alone does not.
    events.function('doc.dirty', () => autosaveRevision !== lastSavedRevision);

    // Every meaningful project change schedules a quiet autosave. Selection
    // operations are not serialized (selection state is intentionally not
    // kept in .ssproj), so they do not create needless archive writes.
    events.on('startSpinner', () => {
        busyOperations++;
    });
    events.on('stopSpinner', () => {
        busyOperations = Math.max(0, busyOperations - 1);
    });
    events.on('edit.apply', (op: any) => {
        if (documentAffectsAutosave(op)) {
            noteDocumentChange();
        }
    });
    events.on('effects.changed', noteDocumentChange);
    events.on('audio.changed', noteDocumentChange);
    events.on('colorLut.changed', noteDocumentChange);
    // Only splat additions/removals are serialized in .ssproj. Camera/debug/
    // helper elements are created during app startup; treating those as
    // document changes used to write an empty local autosave a couple of
    // seconds after every launch.
    events.on('scene.elementAdded', (element: any) => {
        if (element?.type === ElementType.splat) {
            noteDocumentChange();
        }
    });
    events.on('scene.elementRemoved', (element: any) => {
        if (element?.type === ElementType.splat) {
            noteDocumentChange();
        }
    });
    [
        'timeline.frames',
        'timeline.frameRate',
        'timeline.smoothness',
        'timeline.loop',
        'timeline.speedMode',
        'timeline.playSpeed'
    ].forEach(eventName => events.on(eventName, noteDocumentChange));

    // Called once from main after startup/URL imports. If the previous
    // session left an unsaved project in the private default autosave, offer
    // to restore it before the user starts working.
    events.function('doc.checkAutosave', () => checkAutosaveAtStartup());

    // doc name

    let docName: string = null;

    const setDocName = (name: string) => {
        if (name !== docName) {
            docName = name;
            events.fire('doc.name', docName);
        }
    };

    events.function('doc.name', () => {
        return docName;
    });

    events.on('doc.setName', (name) => {
        setDocName(name);
    });
};

export { registerDocEvents };
