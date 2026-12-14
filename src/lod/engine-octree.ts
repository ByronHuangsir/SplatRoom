/**
 * Engine-native octree LOD for streamed SOG containers (`lod-meta.json`).
 *
 * SplatRoom's own runtime LOD (`src/lod/lod.ts` + `editor-lod.ts`) materializes
 * decimated proxy GSplatData. A streamed SOG already carries a spatial octree
 * plus per-leaf LOD levels; instead of re-materializing those levels as
 * SplatRoom proxies, the engine can stream/chunk the file itself through
 * `GSplatOctreeResource` (WebGPU unified path only).
 *
 * This module bridges the browser File/Blob file system used by the importer to
 * the engine's octree asset loader:
 *   - the manifest (`lod-meta.json`) is read from the import file system and
 *     used to construct `GSplatOctreeResource`;
 *   - each leaf unit (`<lod>_<file>/meta.json` + textures) is loaded lazily on
 *     demand through @playcanvas/splat-transform and wrapped in a
 *     `GSplatResource`;
 *   - every unit resource gets SplatRoom's `splatTransform` extra stream
 *     (zero-filled = identity) because our patched copy-to-workbuffer shader
 *     reads it even when the streamed SOG itself has no such column.
 *
 * Editing/state is intentionally out of scope: the editable base asset stays on
 * the Splat and is swapped back whenever an edit/selection/export needs it (see
 * Splat.setEngineOctreeActive and Scene.updateLodSwitching).
 */
import {
    createChunkDataPool,
    getInputFormat,
    materializeToDataTable,
    readFile,
    type ReadFileSystem
} from '@playcanvas/splat-transform';
import {
    Asset,
    GSplatOctreeResource,
    GSplatResource,
    PIXELFORMAT_R16U
} from 'playcanvas';

import { dataTableToGSplatData } from '../io/read/loader';
import type { Splat } from '../splat/splat';

const SPLAT_TRANSFORM_STREAM = [{ name: 'splatTransform', format: PIXELFORMAT_R16U }];

/** Read an entire file from a splat-transform ReadFileSystem. */
const readFileBytes = async (fileSystem: ReadFileSystem, filename: string): Promise<Uint8Array> => {
    const source = await fileSystem.createSource(filename);
    try {
        const stream = source.read();
        try {
            return await stream.readAll();
        } finally {
            stream.close();
        }
    } finally {
        source.close();
    }
};

/**
 * Minimal GSplatAssetLoader contract used by GSplatOctree: load(url, priority),
 * getResource(url), unload(url), dequeue(url), destroy(). The engine calls
 * getResource() while polling each frame and load() when a leaf is wanted.
 */
class OctreeUnitAssetLoader {
    private resources = new Map<string, GSplatResource>();
    private queue = new Map<string, number>();
    private loading = new Set<string>();
    private tokens = new Map<string, number>();
    private failed = new Set<string>();
    private destroyed = false;
    private readonly maxConcurrentLoads = 2;
    private device: any;
    private fileSystem: ReadFileSystem;
    private onLoaded?: () => void;

    constructor(device: any, fileSystem: ReadFileSystem, onLoaded?: () => void) {
        this.device = device;
        this.fileSystem = fileSystem;
        this.onLoaded = onLoaded;
    }

    hasFailed(url: string) {
        return this.failed.has(url);
    }

    load(url: string, priority = 0) {
        if (this.destroyed || this.resources.has(url) || this.loading.has(url) || this.failed.has(url)) {
            return;
        }
        if (this.queue.has(url)) {
            this.queue.set(url, priority);
            return;
        }
        if (this.loading.size < this.maxConcurrentLoads) {
            this.startLoading(url);
        } else {
            this.queue.set(url, priority);
        }
    }

    dequeue(url: string) {
        return this.queue.delete(url);
    }

    unload(url: string) {
        this.queue.delete(url);
        this.failed.delete(url);
        this.loading.delete(url);
        // Invalidate an in-flight load for this url; its result will be discarded.
        this.tokens.set(url, (this.tokens.get(url) ?? 0) + 1);
        const resource = this.resources.get(url);
        if (resource) {
            this.resources.delete(url);
            try {
                resource.destroy();
            } catch { /* best-effort */ }
        }
        this.processQueue();
    }

    getResource(url: string) {
        return this.resources.get(url) ?? null;
    }

    destroy() {
        this.destroyed = true;
        for (const resource of this.resources.values()) {
            try {
                resource.destroy();
            } catch { /* best-effort */ }
        }
        this.resources.clear();
        this.queue.clear();
        this.loading.clear();
        this.tokens.clear();
        this.failed.clear();
    }

    private processQueue() {
        if (this.destroyed) {
            return;
        }
        while (this.loading.size < this.maxConcurrentLoads && this.queue.size > 0) {
            let bestUrl: string | null = null;
            let bestPriority = -Infinity;
            for (const [url, priority] of this.queue) {
                if (bestUrl === null || priority > bestPriority) {
                    bestUrl = url;
                    bestPriority = priority;
                }
            }
            if (bestUrl === null) {
                return;
            }
            this.queue.delete(bestUrl);
            this.startLoading(bestUrl);
        }
    }

    private startLoading(url: string) {
        const token = (this.tokens.get(url) ?? 0) + 1;
        this.tokens.set(url, token);
        this.loading.add(url);
        this.failed.delete(url);
        void this.loadUnit(url, token);
    }

    private async loadUnit(url: string, token: number) {
        const isStale = () => this.destroyed || this.tokens.get(url) !== token;
        try {
            const inputFormat = getInputFormat(url);
            // IMPORTANT: materialize the unit directly. loadGSplatData() would run
            // outlier pruning and could remove rows, breaking the manifest's
            // offset/count row references.
            const sources = await readFile({
                filename: url,
                inputFormat,
                options: {},
                params: [],
                fileSystem: this.fileSystem
            });
            let gsplatData: ReturnType<typeof dataTableToGSplatData> | null = null;
            try {
                const source = sources[0];
                const pool = createChunkDataPool({ chunkSize: source.meta.chunkSize });
                try {
                    const table = await materializeToDataTable(source, pool);
                    gsplatData = dataTableToGSplatData(table);
                } finally {
                    pool.destroy();
                }
            } finally {
                for (const source of sources) {
                    await source.close();
                }
            }
            if (isStale() || !gsplatData) {
                return;
            }
            const resource = new GSplatResource(this.device, gsplatData);
            // SplatRoom patch 9 (copy-to-workbuffer) reads splatTransform from the
            // source resource's format. Streamed SOG units do not have that column,
            // so add a zero-filled stream = identity transform.
            const format: any = (resource as any).format;
            format?.addExtraStreams?.(SPLAT_TRANSFORM_STREAM);
            this.resources.set(url, resource);
            this.onLoaded?.();
        } catch (e) {
            if (!isStale()) {
                this.failed.add(url);
                console.warn('[octree] failed to load LOD unit:', url, e);
            }
        } finally {
            if (this.tokens.get(url) === token) {
                this.loading.delete(url);
                this.processQueue();
            }
        }
    }
}

/**
 * Create and attach the engine-octree asset for a streamed SOG import.
 * Returns false (and leaves the splat untouched) when the device/build cannot
 * use the unified engine path, the manifest is invalid, or construction fails.
 */
export const attachEngineOctreeFromFile = async (
    scene: any,
    fileSystem: ReadFileSystem,
    filename: string,
    splat: Splat
): Promise<boolean> => {
    const app = scene?.app;
    if (!app?.graphicsDevice?.isWebGPU) {
        return false;
    }
    if ((globalThis as any).__SPLATROOM_UNIFIED__ !== true) {
        return false;
    }
    if ((globalThis as any).__SPLATROOM_ENGINE_OCTREE__ === false) {
        return false;
    }

    let asset: Asset | null = null;
    try {
        const bytes = await readFileBytes(fileSystem, filename);
        const manifest = JSON.parse(new TextDecoder().decode(bytes));
        if (!manifest?.tree || !Array.isArray(manifest.filenames) || !(manifest.lodLevels > 0)) {
            return false;
        }

        const loader = new OctreeUnitAssetLoader(app.graphicsDevice, fileSystem, () => {
            // A leaf just arrived: request frames so the engine polls it and
            // updates the work buffer even in on-demand rendering mode.
            scene.forceRender = true;
            scene.requestFrames?.(4);
        });
        const resource = new GSplatOctreeResource(filename, manifest, loader as any);
        asset = new Asset(`${splat.name ?? filename} [engine-octree]`, 'gsplat', { filename });
        app.assets.add(asset);
        asset.resource = resource;
        splat.setEngineOctreeAsset(asset);
        return true;
    } catch (e) {
        console.warn('[octree] failed to create engine octree asset:', e);
        if (asset) {
            try {
                asset.registry?.remove(asset);
                asset.unload();
            } catch { /* best-effort */ }
        }
        return false;
    }
};
