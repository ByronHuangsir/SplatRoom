import {
    ADDRESS_CLAMP_TO_EDGE,
    PIXELFORMAT_RGBA32F,
    GraphicsDevice,
    Mat4,
    Texture
} from 'playcanvas';

// mapping from Mat4 to transposed 3x4 matrix
const idx = [
    0, 4, 8, 12,
    1, 5, 9, 13,
    2, 6, 10, 14
];

// texture data stores 512 matrices per row: 512 * 3 * 4 (rgba) floats
const width = 512 * 3;

// wraps a palette of transform data. transforms are stored as 3x4 (non-perspective)
// matrices
class TransformPalette {
    getTransform: (index: number, transform: Mat4) => void;
    setTransform: (index: number, transform: Mat4) => void;
    // 批量写：见实现处的说明（环控制点形变用，一次上传、一次版本 +1）
    setTransformsBulk: (base: number, values: Float32Array) => void;
    readonly capacity: number;
    alloc: (num?: number) => number;
    free: (num?: number) => void;
    texture: Texture;
    /**
     * 内容版本号：`alloc` / `free` / `setTransform` 各 +1。
     *
     * unified 通路的 work buffer 是**世界空间快照**（copy-to-workbuffer 那一步算出来的），
     * 所以调色板一改就必须**强制重传**一次，否则投影器读到的还是旧 center ⇒ 拖变换 gizmo
     * 画面无反应。`scene.ts` 的 `ensureUnifiedTransformRefresh()` 每帧比这个版本号 +
     * `transformTexture.uploadVersion` 来触发重传。
     */
    version = 0;
    /**
     * 调色板**纹理对象**被换掉时（`alloc` 触发的扩容）的回调。
     *
     * 为什么需要：`transformPalette` 现在是靠 `resource.parameters` 绑进 unified 那份
     * copy-to-workbuffer 材质的，而扩容会 new 一张新纹理 —— 不通知的话引擎手里还是旧的那张。
     * `Splat.bindAsset()` 负责登记这个回调。
     */
    onTextureRealloc: ((texture: Texture) => void) | null = null;

    constructor(device: GraphicsDevice, initialSize = 4096) {
        let texture: Texture;
        let data: Float32Array;

        // reallocate the storage texture and copy over old data
        const realloc = (width: number, height: number) => {
            const newTexture = new Texture(device, {
                name: 'transformPalette',
                width,
                height,
                format: PIXELFORMAT_RGBA32F,
                mipmaps: false,
                addressU: ADDRESS_CLAMP_TO_EDGE,
                addressV: ADDRESS_CLAMP_TO_EDGE
            });

            const newData = newTexture.lock() as Float32Array;
            newTexture.unlock();

            // copy over data if this is a realloc
            if (texture) {
                newData.set(data);

                texture.destroy();
            }

            texture = newTexture;
            data = newData;
            this.onTextureRealloc?.(texture);
        };

        this.getTransform = (index: number, transform: Mat4) => {
            const dst = transform.data;
            for (let i = 0; i < 12; ++i) {
                dst[idx[i]] = data[index * 12 + i];
            }
        };

        this.setTransform = (index: number, transform: Mat4) => {
            const src = transform.data;
            for (let i = 0; i < 12; ++i) {
                data[index * 12 + i] = src[idx[i]];
            }

            texture.upload();
            this.version++;
        };

        /**
         * 批量写调色板（环控制点形变用）。
         *
         * `values` 必须已经是**调色板自己的布局**：每个槽 12 个 float，行主序 3x4：
         * `[m00,m01,m02,tx, m10,m11,m12,ty, m20,m21,m22,tz]`（与 `setTransform` 写进去的一致）。
         *
         * 为什么必须批量：`setTransform` 每调一次就 `texture.upload()` + `version++`。
         * 一次弯曲要写 环数×轴向档×径向档（默认 32×8×8 = 2048）个槽，逐个调用等于
         * 2048 次整张纹理上传 —— 拖动时必然卡死。这里只上传一次、只 +1 版本号
         * （unified 通路的 work buffer 靠这个版本号决定要不要重传，见 scene.ts 的
         * `ensureUnifiedTransformRefresh`，多次 +1 也不会错，但会白白多传一遍）。
         */
        this.setTransformsBulk = (base: number, values: Float32Array) => {
            if (values.length % 12 !== 0) {
                throw new Error(`setTransformsBulk: values.length=${values.length} 不是 12 的整数倍`);
            }
            const num = values.length / 12;
            if (base < 0 || base + num > 0xffff) {
                throw new Error(`setTransformsBulk: 槽位越界 base=${base} num=${num}（上限 65535）`);
            }
            while (base + num > data.length / 12) {
                realloc(width, texture.height * 2);
            }
            data.set(values, base * 12);
            texture.upload();
            this.version++;
        };

        // 还剩多少槽（调用方 alloc 前先自检，避免 alloc 里抛错时留下了半写好的索引）
        Object.defineProperty(this, 'capacity', { get() {
            return 0xffff - nextIdx;
        } });

        // index of the next available matrix. index 0 is identity.
        let nextIdx = 1;

        // allocate one or more matrices from the palette, returns the index of the first matrix
        this.alloc = (num = 1) => {
            const result = nextIdx;
            // 2026-10-20 审查修复（P2-4）：transformTexture 是 Uint16Array，索引 > 65535 会
            // **静默回绕**到低位槽位 ⇒ 高斯指向别人的变换。宁可抛错也不要写坏数据。
            if (nextIdx + num > 0xffff) {
                throw new Error(`transform palette overflow: nextIdx=${nextIdx} + ${num} > 65535`);
            }

            while (nextIdx + num > data.length / 12) {
                realloc(width, texture.height * 2);
            }

            nextIdx += num;

            this.version++;

            return result;
        };

        this.free = (num = 1) => {
            // 下界保护：index 0 是 identity，不能被释放；异常路径的多次 free 也不该把它减成负数
            nextIdx = Math.max(1, nextIdx - num);
            this.version++;
        };

        Object.defineProperty(this, 'texture', { get() {
            return texture;
        } });

        // allocate initial storage
        realloc(width, Math.ceil(initialSize / (width / 3)));

        // initialize first matrix to identity
        this.setTransform(0, Mat4.IDENTITY);
    }
}

export { TransformPalette };
