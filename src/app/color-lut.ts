import {
    ADDRESS_CLAMP_TO_EDGE,
    FILTER_NEAREST,
    PIXELFORMAT_RGBA32F,
    Texture,
    type GraphicsDevice
} from 'playcanvas';

import { buildIdentityLutAtlas, buildLutAtlas, parseCubeLut, type LutAtlas } from '../core/color-lut';
import { Events } from '../core/events';
import type { Scene } from '../scene/scene';
import { i18n } from '../ui/localization';

/**
 * External colour-look LUT.
 *
 * The LUT is a project-level final-image transform: it is applied to the
 * viewport final blit and to the render/copy path used by image/video
 * exports, but not to the splat data itself. It is saved in .ssproj and is
 * included in the autosave payload.
 */

export interface ColorLutMeta {
    name: string;
    enabled: boolean;
    strength: number;
    /** zip entry name containing the original .cube text */
    file?: string;
}

interface ColorLutState {
    loaded: boolean;
    name: string;
    enabled: boolean;
    strength: number;
    /** original .cube text, kept so export can round-trip the file */
    text: string;
}

const state: ColorLutState = {
    loaded: false,
    name: '',
    enabled: false,
    strength: 1,
    text: ''
};

let texture: Texture | null = null;
let textureDevice: GraphicsDevice | null = null;
let identityAtlas: LutAtlas | null = null;

const createLutTexture = (device: GraphicsDevice, atlas: LutAtlas): Texture => {
    const result = new Texture(device, {
        name: 'colorLut',
        width: atlas.width,
        height: atlas.height,
        format: PIXELFORMAT_RGBA32F,
        mipmaps: false,
        minFilter: FILTER_NEAREST,
        magFilter: FILTER_NEAREST,
        addressU: ADDRESS_CLAMP_TO_EDGE,
        addressV: ADDRESS_CLAMP_TO_EDGE
    });
    return result;
};

const tryDirectUpload = (device: GraphicsDevice, target: Texture, atlas: LutAtlas): boolean => {
    try {
        const impl = (target as any)?.impl;
        const wgpu = (device as any)?.wgpu;
        const queue = wgpu?.queue;
        const gpuTexture = impl?.gpuTexture ?? impl?.texture ?? null;
        if (!queue?.writeTexture || !gpuTexture) {
            return false;
        }
        queue.writeTexture(
            { texture: gpuTexture },
            atlas.data,
            { offset: 0, bytesPerRow: atlas.width * 16, rowsPerImage: atlas.height },
            { width: atlas.width, height: atlas.height }
        );
        return true;
    } catch (e) {
        console.warn('[colorLut] direct texture upload failed:', e);
        return false;
    }
};

const uploadAtlas = (device: GraphicsDevice, atlas: LutAtlas) => {
    if (!texture || textureDevice !== device) {
        texture = createLutTexture(device, atlas);
        textureDevice = device;
    }
    if (tryDirectUpload(device, texture, atlas)) {
        return;
    }
    // WebGL path (the unified/WebGPU path above avoids Texture.lock(), which
    // is known to stall the GPU-sorted import path).
    const data = texture.lock() as Float32Array;
    if (data) {
        data.set(atlas.data);
        texture.unlock();
    }
};

const ensureTexture = (device: GraphicsDevice) => {
    if (!texture || textureDevice !== device) {
        identityAtlas ??= buildIdentityLutAtlas();
        uploadAtlas(device, identityAtlas);
    }
    return texture;
};

/** Read by the viewport final-pass and the RGBA readback shader. */
export interface ColorLutRenderState {
    enabled: boolean;
    strength: number;
    texture: Texture | null;
}

export const getColorLutRenderState = (device: GraphicsDevice): ColorLutRenderState => {
    return {
        enabled: state.loaded && state.enabled && state.strength > 0,
        strength: state.strength,
        texture: ensureTexture(device)
    };
};

const resetState = () => {
    state.loaded = false;
    state.name = '';
    state.enabled = false;
    state.strength = 1;
    state.text = '';
};

export const registerColorLutEvents = (events: Events, getScene: () => Scene | null) => {
    const invalidate = () => {
        const scene = getScene();
        if (scene) {
            scene.forceRender = true;
        }
        events.fire('colorLut.changed');
    };

    const refreshIdentity = () => {
        const scene = getScene();
        if (scene) {
            identityAtlas ??= buildIdentityLutAtlas();
            uploadAtlas(scene.graphicsDevice, identityAtlas);
        }
    };

    events.function('colorLut.getState', () => {
        return {
            loaded: state.loaded,
            name: state.name,
            enabled: state.enabled,
            strength: state.strength
        };
    });

    events.function('colorLut.import', async (file: File) => {
        try {
            const text = await file.text();
            const lut = parseCubeLut(text);
            const atlas = buildLutAtlas(lut);
            const scene = getScene();
            if (scene) {
                uploadAtlas(scene.graphicsDevice, atlas);
            }
            state.loaded = true;
            state.name = file.name.replace(/\.cube$/i, '') || file.name || 'LUT';
            state.enabled = true;
            state.strength = 1;
            state.text = text;
            invalidate();
            return { ok: true };
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            console.error('[colorLut] import failed:', error);
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('colorLut.import-failed'),
                message: detail
            });
            return { ok: false, error: detail };
        }
    });

    events.function('colorLut.export', () => {
        if (!state.loaded || !state.text) return false;
        const blob = new Blob([state.text], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${state.name || 'look'}.cube`;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 0);
        return true;
    });

    events.function('colorLut.clear', () => {
        resetState();
        refreshIdentity();
        invalidate();
    });

    events.on('colorLut.setStrength', (value: number) => {
        const strength = Math.max(0, Math.min(1, Number(value) || 0));
        if (strength === state.strength) return;
        state.strength = strength;
        invalidate();
    });

    events.on('colorLut.setEnabled', (enabled: boolean) => {
        if (state.enabled === enabled) return;
        state.enabled = enabled;
        invalidate();
    });

    events.on('scene.clear', () => {
        resetState();
        refreshIdentity();
        events.fire('colorLut.changed');
    });

    events.function('docSerialize.colorLut', () => {
        if (!state.loaded) {
            return { meta: null, file: null };
        }
        return {
            meta: {
                name: state.name,
                enabled: state.enabled,
                strength: state.strength,
                file: 'color_lut.cube'
            } satisfies ColorLutMeta,
            file: {
                filename: 'color_lut.cube',
                data: new TextEncoder().encode(state.text)
            }
        };
    });

    events.function('docDeserialize.colorLut', (meta: ColorLutMeta | null | undefined, text?: string | null) => {
        if (!meta || typeof text !== 'string') {
            resetState();
            refreshIdentity();
            events.fire('colorLut.changed');
            return;
        }
        try {
            const lut = parseCubeLut(text);
            const atlas = buildLutAtlas(lut);
            const scene = getScene();
            if (scene) {
                uploadAtlas(scene.graphicsDevice, atlas);
            }
            state.loaded = true;
            state.name = typeof meta.name === 'string' ? meta.name : 'LUT';
            state.enabled = meta.enabled !== false;
            state.strength = Number.isFinite(Number(meta.strength)) ?
                Math.max(0, Math.min(1, Number(meta.strength))) :
                1;
            state.text = text;
        } catch (error) {
            console.error('[colorLut] project LUT restore failed:', error);
            resetState();
            refreshIdentity();
        }
        const scene = getScene();
        if (scene) scene.forceRender = true;
        events.fire('colorLut.changed');
    });

    // Let the color panel refresh after the event API becomes available.
    events.fire('colorLut.changed');
};
