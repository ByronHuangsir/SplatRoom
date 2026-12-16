import {
    SEMANTIC_POSITION,
    drawQuadWithShader,
    BoundingBox,
    GraphicsDevice,
    RenderTarget,
    ScopeSpace,
    Shader,
    ShaderUtils,
    BlendState
} from 'playcanvas';

import { BufferPool } from './buffer-pool';
import { CalcBound } from './calc-bound';
import { CalcHistogram, CalcHistogramOptions } from './calc-histogram';
import { CalcPositions } from './calc-positions';
import { Intersect, IntersectOptions } from './intersect';
import { SelectByRange, SelectByRangeOptions } from './select-by-range';
import { getColorLutRenderState } from '../app/color-lut';
import { Splat } from '../splat/splat';

const resolve = (scope: ScopeSpace, values: any) => {
    for (const key in values) {
        scope.resolve(key).setValue(values[key]);
    }
};

// gpu processor for splat data. methods are plain (no internal serialisation):
// callers that need ordering relative to other async work must run them inside
// a shared CommandQueue task. see src/command-queue.ts.
class DataProcessor {
    private device: GraphicsDevice;
    private copyShader: Shader;

    // shared pool of readback buffers used by GPU passes that hand bytes back
    // to the caller. Callers receive ownership and must call releaseMask() when
    // done.
    private bufferPool = new BufferPool();

    // instances
    private intersectImpl: Intersect;
    private calcBoundImpl: CalcBound;
    private calcPositionsImpl: CalcPositions;
    private calcHistogramImpl: CalcHistogram;
    private selectByRangeImpl: SelectByRange;

    constructor(device: GraphicsDevice) {
        this.device = device;

        this.copyShader = ShaderUtils.createShader(device, {
            uniqueName: 'copyShader',
            attributes: {
                vertex_position: SEMANTIC_POSITION
            },
            vertexGLSL: `
                attribute vec2 vertex_position;
                void main(void) {
                    gl_Position = vec4(vertex_position, 0.0, 1.0);
                }
            `,
            fragmentGLSL: `
                uniform sampler2D colorTex;
                uniform sampler2D colorLut;
                uniform float lutEnabled;
                uniform float lutStrength;

                const int LUT_N = 33;
                const int LUT_MAX = 32;

                vec3 applyColorLut(vec3 color) {
                    if (lutEnabled < 0.5 || lutStrength <= 0.0) {
                        return color;
                    }
                    vec3 p = clamp(color, vec3(0.0), vec3(1.0)) * float(LUT_MAX);
                    ivec3 i0 = ivec3(floor(p));
                    ivec3 i1 = min(i0 + ivec3(1), ivec3(LUT_MAX));
                    vec3 f = p - vec3(i0);

                    vec3 c000 = texelFetch(colorLut, ivec2(i0.z * LUT_N + i0.x, i0.y), 0).rgb;
                    vec3 c100 = texelFetch(colorLut, ivec2(i0.z * LUT_N + i1.x, i0.y), 0).rgb;
                    vec3 c010 = texelFetch(colorLut, ivec2(i0.z * LUT_N + i0.x, i1.y), 0).rgb;
                    vec3 c110 = texelFetch(colorLut, ivec2(i0.z * LUT_N + i1.x, i1.y), 0).rgb;
                    vec3 c001 = texelFetch(colorLut, ivec2(i1.z * LUT_N + i0.x, i0.y), 0).rgb;
                    vec3 c101 = texelFetch(colorLut, ivec2(i1.z * LUT_N + i1.x, i0.y), 0).rgb;
                    vec3 c011 = texelFetch(colorLut, ivec2(i1.z * LUT_N + i0.x, i1.y), 0).rgb;
                    vec3 c111 = texelFetch(colorLut, ivec2(i1.z * LUT_N + i1.x, i1.y), 0).rgb;

                    vec3 c00 = mix(c000, c100, f.x);
                    vec3 c10 = mix(c010, c110, f.x);
                    vec3 c01 = mix(c001, c101, f.x);
                    vec3 c11 = mix(c011, c111, f.x);
                    vec3 c0 = mix(c00, c10, f.y);
                    vec3 c1 = mix(c01, c11, f.y);
                    vec3 lutColor = mix(c0, c1, f.z);
                    return mix(color, lutColor, clamp(lutStrength, 0.0, 1.0));
                }
                void main(void) {
                    ivec2 texel = ivec2(gl_FragCoord.xy);
                    vec4 color = texelFetch(colorTex, texel, 0);
                    color.rgb = applyColorLut(color.rgb);
                    gl_FragColor = color;
                }
            `
        });

        // create instances
        this.intersectImpl = new Intersect(device);
        this.calcBoundImpl = new CalcBound(device);
        this.calcPositionsImpl = new CalcPositions(device);
        this.calcHistogramImpl = new CalcHistogram(device);
        this.selectByRangeImpl = new SelectByRange(device);
    }

    // calculate the intersection of a mask canvas with splat centers.
    // returns an owned mask buffer the caller must release via releaseMask().
    intersect(options: IntersectOptions, splat: Splat) {
        return this.intersectImpl.run(options, splat, this.bufferPool);
    }

    // use gpu to calculate both selected and visible bounds in a single pass
    calcBound(splat: Splat, selectionBound: BoundingBox, localBound: BoundingBox): Promise<void> {
        return this.calcBoundImpl.run(splat, selectionBound, localBound);
    }

    // calculate world-space splat positions
    calcPositions(splat: Splat) {
        return this.calcPositionsImpl.run(splat);
    }

    // calculate histogram (bin counts + min/max) entirely on GPU
    calcHistogram(splat: Splat, mode: number, options?: CalcHistogramOptions) {
        return this.calcHistogramImpl.run(splat, mode, options);
    }

    // compute a per-splat byte mask (255 = in range and visible, 0 = not) for
    // the given histogram bucket range. mode matches the propMode dispatch in
    // src/shaders/splat-value-shader.ts (0..20 = built-in props, 21+N = f_rest_N).
    // returns an owned mask buffer the caller must release via releaseMask().
    selectByRange(splat: Splat, mode: number, options: SelectByRangeOptions) {
        return this.selectByRangeImpl.run(splat, mode, options, this.bufferPool);
    }

    // release a mask buffer returned by intersect() or selectByRange() back to
    // the pool so subsequent calls can reuse it without re-allocating.
    releaseMask(mask: Uint8Array) {
        this.bufferPool.release(mask);
    }

    copyRt(source: RenderTarget, dest: RenderTarget) {
        const { device } = this;
        const lut = getColorLutRenderState(device);

        resolve(device.scope, {
            colorTex: source.colorBuffer,
            colorLut: lut.texture,
            lutEnabled: lut.enabled ? 1 : 0,
            lutStrength: lut.strength
        });

        device.setBlendState(BlendState.NOBLEND);
        drawQuadWithShader(device, dest, this.copyShader);
    }
}

export { DataProcessor };
export type { IntersectOptions, CalcHistogramOptions, SelectByRangeOptions };
export { MaskOptions, RectOptions, SphereOptions, BoxOptions } from './intersect';
