/**
 * External .cube colour LUT support.
 *
 * A .cube file can describe either a 1D per-channel LUT or a 3D RGB lookup.
 * We normalise both into a fixed 33³ LUT so the final blit/copy shaders can
 * sample one stable RGBA32F 2D atlas (a horizontal strip of 33 slices).
 *
 * Atlas layout:
 *   width  = N * N   (x = b * N + r)
 *   height = N       (y = g)
 *   each texel = (outputR, outputG, outputB, 1)
 *
 * The atlas is indexed by a 0..1 display-referred colour. The shader clamps
 * the input and does manual trilinear interpolation with texelFetch, so the
 * texture itself needs no filtering.
 */

export type ColorLutKind = '1d' | '3d';

export interface CubeLut {
    kind: ColorLutKind;
    /** axis size (3D) or ramp size (1D) */
    size: number;
    domainMin: [number, number, number];
    domainMax: [number, number, number];
    /** 1D: size * 3 values; 3D: size³ * 3 values, red fastest, blue slowest */
    data: Float32Array;
    title: string;
}

export interface LutAtlas {
    size: number;
    width: number;
    height: number;
    /** RGBA float data */
    data: Float32Array;
}

/** Internal LUT resolution. Keep in sync with the shader constants. */
export const COLOR_LUT_SIZE = 33;
export const COLOR_LUT_MAX_IMPORT_SIZE = 129;

const parseVector3 = (parts: string[]): [number, number, number] => {
    if (parts.length < 4) {
        throw new Error('DOMAIN_MIN/DOMAIN_MAX requires three numbers');
    }
    return [Number(parts[1]), Number(parts[2]), Number(parts[3])];
};

/**
 * Parse a .cube file. Unknown header fields are ignored; comments and inline
 * comments are stripped. Both LUT_1D_SIZE and LUT_3D_SIZE are supported.
 */
const parseCubeLut = (text: string): CubeLut => {
    if (typeof text !== 'string' || text.length === 0) {
        throw new Error('empty LUT file');
    }

    let kind: ColorLutKind | null = null;
    let size = 0;
    let title = '';
    let domainMin: [number, number, number] = [0, 0, 0];
    let domainMax: [number, number, number] = [1, 1, 1];
    const values: number[] = [];

    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    for (const original of lines) {
        const hash = original.indexOf('#');
        const line = (hash >= 0 ? original.slice(0, hash) : original).trim();
        if (!line) continue;

        // A header begins with a letter (TITLE, LUT_..., DOMAIN_...). Data
        // rows begin with a number, possibly in scientific notation.
        if (/^[a-z_]/i.test(line)) {
            const parts = line.split(/\s+/);
            const keyword = parts[0].toUpperCase();
            if (keyword === 'TITLE') {
                title = line.slice(parts[0].length).trim().replace(/^"(.*)"$/, '$1');
            } else if (keyword === 'LUT_3D_SIZE') {
                kind = '3d';
                size = parseInt(parts[1], 10);
            } else if (keyword === 'LUT_1D_SIZE') {
                kind = '1d';
                size = parseInt(parts[1], 10);
            } else if (keyword === 'DOMAIN_MIN') {
                domainMin = parseVector3(parts);
            } else if (keyword === 'DOMAIN_MAX') {
                domainMax = parseVector3(parts);
            }
            continue;
        }

        for (const token of line.split(/\s+/)) {
            const value = Number(token);
            if (!Number.isFinite(value)) {
                throw new Error(`invalid LUT data value: ${token}`);
            }
            values.push(value);
        }
    }

    if (!kind) {
        throw new Error('missing LUT_3D_SIZE / LUT_1D_SIZE');
    }
    if (!Number.isInteger(size) || size < 2 || size > COLOR_LUT_MAX_IMPORT_SIZE) {
        throw new Error(`invalid LUT size: ${size}`);
    }
    const expected = kind === '3d' ? size * size * size * 3 : size * 3;
    if (values.length !== expected) {
        throw new Error(`LUT data length mismatch (expected ${expected}, got ${values.length})`);
    }

    return {
        kind,
        size,
        domainMin,
        domainMax,
        data: new Float32Array(values),
        title
    };
};

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** Trilinear 3D LUT sample at normalised r/g/b. */
const sampleLut3D = (lut: CubeLut, r: number, g: number, b: number): [number, number, number] => {
    const max = lut.size - 1;
    const x = clamp01(r) * max;
    const y = clamp01(g) * max;
    const z = clamp01(b) * max;
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
    const x1 = Math.min(x0 + 1, max), y1 = Math.min(y0 + 1, max), z1 = Math.min(z0 + 1, max);
    const fx = x - x0, fy = y - y0, fz = z - z0;
    const s = lut.size;
    const d = lut.data;
    const at = (ix: number, iy: number, iz: number, ch: number) => d[((iz * s + iy) * s + ix) * 3 + ch];
    const out: [number, number, number] = [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) {
        const c000 = at(x0, y0, z0, ch);
        const c100 = at(x1, y0, z0, ch);
        const c010 = at(x0, y1, z0, ch);
        const c110 = at(x1, y1, z0, ch);
        const c001 = at(x0, y0, z1, ch);
        const c101 = at(x1, y0, z1, ch);
        const c011 = at(x0, y1, z1, ch);
        const c111 = at(x1, y1, z1, ch);
        const c00 = c000 + (c100 - c000) * fx;
        const c10 = c010 + (c110 - c010) * fx;
        const c01 = c001 + (c101 - c001) * fx;
        const c11 = c011 + (c111 - c011) * fx;
        const c0 = c00 + (c10 - c00) * fy;
        const c1 = c01 + (c11 - c01) * fy;
        out[ch] = c0 + (c1 - c0) * fz;
    }
    return out;
};

/** Sample one channel of a 1D ramp. */
const sampleLut1D = (lut: CubeLut, channel: number, value: number): number => {
    const max = lut.size - 1;
    const x = clamp01(value) * max;
    const i0 = Math.min(Math.floor(x), max);
    const i1 = Math.min(i0 + 1, max);
    const t = x - i0;
    const a = lut.data[i0 * 3 + channel];
    const b = lut.data[i1 * 3 + channel];
    return a + (b - a) * t;
};

/** Build the RGBA atlas used by the render shaders. */
const buildLutAtlas = (lut: CubeLut, outSize = COLOR_LUT_SIZE): LutAtlas => {
    const n = outSize;
    const width = n * n;
    const height = n;
    const data = new Float32Array(width * height * 4);
    for (let b = 0; b < n; b++) {
        const bn = n > 1 ? b / (n - 1) : 0;
        for (let g = 0; g < n; g++) {
            const gn = n > 1 ? g / (n - 1) : 0;
            for (let r = 0; r < n; r++) {
                const rn = n > 1 ? r / (n - 1) : 0;
                let out: [number, number, number];
                if (lut.kind === '3d') {
                    out = sampleLut3D(lut, rn, gn, bn);
                } else {
                    out = [
                        sampleLut1D(lut, 0, rn),
                        sampleLut1D(lut, 1, gn),
                        sampleLut1D(lut, 2, bn)
                    ];
                }
                const offset = ((g * width) + (b * n + r)) * 4;
                data[offset] = out[0];
                data[offset + 1] = out[1];
                data[offset + 2] = out[2];
                data[offset + 3] = 1;
            }
        }
    }
    return { size: n, width, height, data };
};

/** Identity atlas used while no external LUT is loaded (sampler must stay valid). */
const buildIdentityLutAtlas = (outSize = COLOR_LUT_SIZE): LutAtlas => {
    const n = outSize;
    const width = n * n;
    const height = n;
    const data = new Float32Array(width * height * 4);
    for (let b = 0; b < n; b++) {
        for (let g = 0; g < n; g++) {
            for (let r = 0; r < n; r++) {
                const offset = ((g * width) + (b * n + r)) * 4;
                data[offset] = n > 1 ? r / (n - 1) : 0;
                data[offset + 1] = n > 1 ? g / (n - 1) : 0;
                data[offset + 2] = n > 1 ? b / (n - 1) : 0;
                data[offset + 3] = 1;
            }
        }
    }
    return { size: n, width, height, data };
};

export { parseCubeLut, buildLutAtlas, buildIdentityLutAtlas };
