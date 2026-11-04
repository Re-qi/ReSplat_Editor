/**
 * Unified loader for all splat file formats using splat-transform.
 */

import {
    getInputFormat,
    readFile,
    sortMortonOrder,
    createChunkDataPool,
    materializeToDataTable,
    selectLod,
    Column,
    ColumnType,
    DataTable,
    Options,
    ChunkSource,
    ChunkLayer,
    ChunkData,
    ChunkDataPool,
    ReadFileSystem,
    Transform,
    WebPCodec,
    ZipReadFileSystem
} from '@playcanvas/splat-transform';
import { GSplatData } from 'playcanvas';

type LoadResult = {
    gsplatData: GSplatData;
    transform: Transform;
};

// invoked when a file contains multiple LODs. returns the LOD index to load,
// or null to cancel the load.
type PickLod = (lodCounts: readonly number[]) => Promise<number | null>;

// maximum splat count considered reasonable to load, used to select a default
// LOD level for multi-LOD formats (e.g. LCC)
const LOD_MAX_SPLATS = 20_000_000;

// pick the most detailed LOD under the splat limit, or the least detailed
// when all levels exceed it
const defaultLodIndex = (lodCounts: readonly number[]) => {
    const candidates = lodCounts.map((count, index) => ({ count, index }));
    const under = candidates.filter(c => c.count < LOD_MAX_SPLATS);
    if (under.length > 0) {
        return under.reduce((a, b) => (b.count > a.count ? b : a)).index;
    }
    return candidates.reduce((a, b) => (b.count < a.count ? b : a)).index;
};

/** Error thrown when a SOG file exceeds the safe memory threshold */
class SOGTooLargeError extends Error {
    count: number;
    constructor(message: string, count: number) {
        super(message);
        this.name = 'SOGTooLargeError';
        this.count = count;
    }
}

/**
 * Default options for readFile.
 */
const defaultOptions: Options = {
    iterations: 10,
    lodSelect: [],
    unbundled: false,
    lodChunkCount: 512,
    lodChunkExtent: 16
};

/**
 * Map splat-transform column types to GSplatData property types.
 */
const columnTypeToGSplatType = (colType: ColumnType | null): string => {
    switch (colType) {
        case 'int8': return 'char';
        case 'uint8': return 'uchar';
        case 'int16': return 'short';
        case 'uint16': return 'ushort';
        case 'int32': return 'int';
        case 'uint32': return 'uint';
        case 'float32': return 'float';
        case 'float64': return 'double';
        default: return 'float';
    }
};

/**
 * Convert a splat-transform DataTable to PlayCanvas GSplatData.
 */
const dataTableToGSplatData = (dataTable: DataTable): GSplatData => {
    const properties = dataTable.columns.map((col: Column) => ({
        type: columnTypeToGSplatType(col.dataType),
        name: col.name,
        storage: col.data,
        byteSize: col.data.BYTES_PER_ELEMENT
    }));

    const gsplatData = new GSplatData([{
        name: 'vertex',
        count: dataTable.numRows,
        properties
    }]);

    // Support loading 2D splats by adding scale_2 property with almost 0 scale
    if (gsplatData.getProp('scale_0') && gsplatData.getProp('scale_1') && !gsplatData.getProp('scale_2')) {
        const scale2 = new Float32Array(gsplatData.numSplats).fill(Math.log(1e-6));
        gsplatData.addProp('scale_2', scale2);

        // Place the new scale_2 property just after scale_1
        const props = gsplatData.getElement('vertex').properties;
        props.splice(props.findIndex((prop: any) => prop.name === 'scale_1') + 1, 0, props.splice(props.length - 1, 1)[0]);
    }

    return gsplatData;
};

/**
 * Estimated memory needed per gaussian for the core Float32Array columns
 * (14 columns: x,y,z, scale_0-2, f_dc_0-2, opacity, rot_0-3 = 14 × 4 bytes)
 * Plus ~1.5x overhead for WebP decode buffers and temporary allocations.
 */
const BYTES_PER_GAUSSIAN_ESTIMATE = 14 * 4 * 1.5; // ~84 bytes per gaussian (SOG default)
const BYTES_PER_PLY_PROPERTY = 4; // float32 = 4 bytes each
const PEAK_MEMORY_FACTOR = 2.5; // file + parsed + overhead

/** Thresholds for SOG file size warnings (in gaussians) */
const SOG_WARN_COUNT = 15_000_000;   // ~1.5 GB — show a warning
const SOG_BLOCK_COUNT = 30_000_000;  // ~3.0 GB — block and require confirmation

/**
 * Read meta.json from a bundled SOG file and return the gaussian count.
 * This is a lightweight check before the full load.
 */
const getSOGCount = async (source: ReadFileSystem, zipFs: ZipReadFileSystem): Promise<number> => {
    const metaBytes = await (await zipFs.createSource('meta.json')).read().readAll();
    const rawMeta = JSON.parse(new TextDecoder().decode(metaBytes));
    return rawMeta.count ?? rawMeta.numPoints ?? 0;
};

/**
 * Materialize the first source returned by readFile into a DataTable.
 * readFile returns lazy ChunkSource[]; multi-LOD sources (e.g. LCC) are
 * reduced to a single LOD before materializing - chosen by the pickLod
 * callback when supplied, otherwise the most detailed level with a
 * reasonable splat count. Returns null if pickLod cancels the load.
 */
const materializeFirst = async (sources: ChunkSource[], pickLod?: PickLod): Promise<DataTable | null> => {
    const source = sources[0];
    const pool = createChunkDataPool({ chunkSize: source.meta.chunkSize });
    try {
        let single = source;
        if (source.meta.numLods > 1) {
            const { lodCounts } = source.meta;
            const lod = pickLod ? await pickLod(lodCounts) : defaultLodIndex(lodCounts);
            if (lod === null) {
                return null;
            }
            single = selectLod(source, lod);
        }
        return await materializeToDataTable(single, pool);
    } finally {
        for (const s of sources) {
            await s.close();
        }
        pool.destroy();
    }
};

/**
 * Load a file using splat-transform and convert to GSplatData.
 * Returns null if the user cancels LOD selection.
 * @param filename - The filename to load
 * @param fileSystem - The file system to read from
 * @param skipReorder - Skip morton reordering (for files already in morton order or animation playback)
 * @param pickLod - Invoked when the file contains multiple LODs to choose which to load
 */
const loadGSplatData = async (filename: string, fileSystem: ReadFileSystem, skipReorder?: boolean, pickLod?: PickLod): Promise<LoadResult | null> => {
    const inputFormat = getInputFormat(filename);
    const lowerFilename = filename.toLowerCase();

    // Handle bundled SOG (.sog extension) - wrap with ZipReadFileSystem
    if (inputFormat === 'sog' && lowerFilename.endsWith('.sog')) {
        const source = await fileSystem.createSource(filename);
        const zipFs = new ZipReadFileSystem(source);
        try {
            const sources = await readFile({
                filename: 'meta.json',
                inputFormat: 'sog',
                options: defaultOptions,
                params: [],
                fileSystem: zipFs
            });
            const dataTable = await materializeFirst(sources, pickLod);
            if (!dataTable) {
                return null;
            }
            return { gsplatData: dataTableToGSplatData(dataTable), transform: dataTable.transform };
        } finally {
            zipFs.close();
        }
    }

    // Read the file using splat-transform
    const sources = await readFile({
        filename,
        inputFormat,
        options: defaultOptions,
        params: [],
        fileSystem
    });

    const dataTable = await materializeFirst(sources, pickLod);
    if (!dataTable) {
        return null;
    }

    // Reorder data into morton order for better render performance.
    // Skip reordering for:
    // - SOG format (already in morton order)
    // - Compressed PLY (already in morton order from write-compressed-ply)
    // - When skipReorder is true (animation frames need speed)
    const isCompressedPly = lowerFilename.endsWith('.compressed.ply');
    if (inputFormat !== 'sog' && !isCompressedPly && !skipReorder) {
        const indices = new Uint32Array(dataTable.numRows);
        for (let i = 0; i < indices.length; i++) {
            indices[i] = i;
        }
        sortMortonOrder(dataTable, indices);
        dataTable.permuteRowsInPlace(indices);
    }

    // Convert to GSplatData
    return { gsplatData: dataTableToGSplatData(dataTable), transform: dataTable.transform };
};

// ---- Stride-sampled SOG loader (for decimating large files during load) ----

// Replicated from @playcanvas/splat-transform internals — not exported publicly.
const invLogTransform = (v: number): number => {
    const a = Math.abs(v);
    const e = Math.exp(a) - 1;
    return v < 0 ? -e : e;
};

const unpackQuat = (px: number, py: number, pz: number, tag: number): [number, number, number, number] => {
    const maxComp = tag - 252;
    const a = px / 255 * 2 - 1;
    const b = py / 255 * 2 - 1;
    const c = pz / 255 * 2 - 1;
    const sqrt2 = Math.SQRT2;
    const comps = [0, 0, 0, 0];
    const idx = [
        [1, 2, 3],
        [0, 2, 3],
        [0, 1, 3],
        [0, 1, 2]
    ][maxComp];
    comps[idx[0]] = a / sqrt2;
    comps[idx[1]] = b / sqrt2;
    comps[idx[2]] = c / sqrt2;
    const t = 1 - (comps[0] ** 2 + comps[1] ** 2 + comps[2] ** 2 + comps[3] ** 2);
    comps[maxComp] = Math.sqrt(Math.max(0, t));
    return comps as [number, number, number, number];
};

const sigmoidInv = (y: number): number => {
    const e = Math.min(1 - 1e-6, Math.max(1e-6, y));
    return Math.log(e / (1 - e));
};

/**
 * Load a SOG file with stride sampling to reduce gaussian count during loading.
 *
 * Unlike `loadGSplatData` which allocates columns for ALL gaussians and OOMs
 * on large files, this function decodes the WebP textures normally but only
 * samples every Nth gaussian, allocating columns for `count / stride` elements.
 *
 * @param filename - Path to the .sog file
 * @param fileSystem - File system to read from
 * @param decimatePercent - Percentage of gaussians to keep (1-100)
 */
const loadSogDecimated = async (
    filename: string,
    fileSystem: ReadFileSystem,
    decimatePercent: number
): Promise<LoadResult> => {
    const source = await fileSystem.createSource(filename);
    const zipFs = new ZipReadFileSystem(source);
    try {
        // 1. Read meta.json
        const metaBytes = await (await zipFs.createSource('meta.json')).read().readAll();
        const meta = JSON.parse(new TextDecoder().decode(metaBytes));
        const originalCount: number = meta.count;

        if (meta.version !== 2) {
            throw new Error(`Stride-sampled SOG loading only supports version 2, got ${meta.version}`);
        }

        // 2. Calculate target count and stride
        const targetCount = Math.max(1, Math.floor(originalCount * decimatePercent / 100));
        const stride = Math.max(1, Math.floor(originalCount / targetCount));
        const actualCount = Math.ceil(originalCount / stride);

        // 3. Allocate columns at target size
        const columns = [
            new Column('x', new Float32Array(actualCount)),
            new Column('y', new Float32Array(actualCount)),
            new Column('z', new Float32Array(actualCount)),
            new Column('scale_0', new Float32Array(actualCount)),
            new Column('scale_1', new Float32Array(actualCount)),
            new Column('scale_2', new Float32Array(actualCount)),
            new Column('f_dc_0', new Float32Array(actualCount)),
            new Column('f_dc_1', new Float32Array(actualCount)),
            new Column('f_dc_2', new Float32Array(actualCount)),
            new Column('opacity', new Float32Array(actualCount)),
            new Column('rot_0', new Float32Array(actualCount)),
            new Column('rot_1', new Float32Array(actualCount)),
            new Column('rot_2', new Float32Array(actualCount)),
            new Column('rot_3', new Float32Array(actualCount))
        ];

        // 4. Helper: read file bytes from ZIP
        const load = async (name: string): Promise<Uint8Array> => {
            const src = await zipFs.createSource(name);
            try {
                return await src.read().readAll();
            } finally {
                src.close();
            }
        };

        // 5. Decode WebP images
        const decoder = await WebPCodec.create();

        // --- means ---
        const meansLoWebp = await load(meta.means.files[0]);
        const meansHiWebp = await load(meta.means.files[1]);
        const { rgba: lo, width, height } = decoder.decodeRGBA(meansLoWebp);
        const { rgba: hi } = decoder.decodeRGBA(meansHiWebp);
        if (width * height < originalCount) {
            throw new Error('SOG means texture too small for count');
        }
        const { mins, maxs } = meta.means;
        const xCol = columns[0].data;
        const yCol = columns[1].data;
        const zCol = columns[2].data;
        const xMin = mins[0], xScale = (maxs[0] - mins[0]) || 1;
        const yMin = mins[1], yScale = (maxs[1] - mins[1]) || 1;
        const zMin = mins[2], zScale = (maxs[2] - mins[2]) || 1;
        for (let i = 0, t = 0; i < originalCount && t < actualCount; i += stride, t++) {
            const o = i * 4;
            const x16 = lo[o] | (hi[o] << 8);
            const y16 = lo[o + 1] | (hi[o + 1] << 8);
            const z16 = lo[o + 2] | (hi[o + 2] << 8);
            xCol[t] = invLogTransform(xMin + xScale * (x16 / 65535));
            yCol[t] = invLogTransform(yMin + yScale * (y16 / 65535));
            zCol[t] = invLogTransform(zMin + zScale * (z16 / 65535));
        }

        // --- quats ---
        const quatsWebp = await load(meta.quats.files[0]);
        const { rgba: qr, width: qw, height: qh } = decoder.decodeRGBA(quatsWebp);
        if (qw * qh < originalCount) {
            throw new Error('SOG quats texture too small for count');
        }
        const r0 = columns[10].data;
        const r1 = columns[11].data;
        const r2 = columns[12].data;
        const r3 = columns[13].data;
        for (let i = 0, t = 0; i < originalCount && t < actualCount; i += stride, t++) {
            const o = i * 4;
            const tag = qr[o + 3];
            if (tag < 252 || tag > 255) {
                r0[t] = 1; r1[t] = 0; r2[t] = 0; r3[t] = 0;
                continue;
            }
            const [w, x, y, z] = unpackQuat(qr[o], qr[o + 1], qr[o + 2], tag);
            r0[t] = w; r1[t] = x; r2[t] = y; r3[t] = z;
        }

        // --- scales ---
        const scalesWebp = await load(meta.scales.files[0]);
        const { rgba: sl, width: sw, height: sh } = decoder.decodeRGBA(scalesWebp);
        if (sw * sh < originalCount) {
            throw new Error('SOG scales texture too small for count');
        }
        const sCode = new Float32Array(meta.scales.codebook);
        const s0 = columns[3].data;
        const s1 = columns[4].data;
        const s2 = columns[5].data;
        for (let i = 0, t = 0; i < originalCount && t < actualCount; i += stride, t++) {
            const o = i * 4;
            s0[t] = sCode[sl[o]];
            s1[t] = sCode[sl[o + 1]];
            s2[t] = sCode[sl[o + 2]];
        }

        // --- sh0 ---
        const sh0Webp = await load(meta.sh0.files[0]);
        const { rgba: c0, width: cw, height: ch } = decoder.decodeRGBA(sh0Webp);
        if (cw * ch < originalCount) {
            throw new Error('SOG sh0 texture too small for count');
        }
        const cCode = new Float32Array(meta.sh0.codebook);
        const dc0 = columns[6].data;
        const dc1 = columns[7].data;
        const dc2 = columns[8].data;
        const opCol = columns[9].data;
        for (let i = 0, t = 0; i < originalCount && t < actualCount; i += stride, t++) {
            const o = i * 4;
            dc0[t] = cCode[c0[o]];
            dc1[t] = cCode[c0[o + 1]];
            dc2[t] = cCode[c0[o + 2]];
            opCol[t] = sigmoidInv(c0[o + 3] / 255);
        }

        // --- shN (skip for stride-sampled: adds many columns per gaussian) ---
        if (meta.shN && meta.shN.bands > 0) {
            console.warn('[ReSplat] Stride-sampled SOG: skipping shN bands — they will be missing from the result');
        }

        const dataTable = new DataTable(columns, Transform.PLY);
        return { gsplatData: dataTableToGSplatData(dataTable), transform: dataTable.transform };
    } finally {
        zipFs.close();
    }
};

/**
 * Read meta.json from a bundled SOG file to get the gaussian count and metadata.
 * Returns null if the file can't be read.
 */
const readSogMeta = async (fileSystem: ReadFileSystem, filename: string): Promise<{ count: number; estMemMB: number } | null> => {
    let source;
    try {
        source = await fileSystem.createSource(filename);
        const zipFs = new ZipReadFileSystem(source);
        try {
            const metaBytes = await (await zipFs.createSource('meta.json')).read().readAll();
            const meta = JSON.parse(new TextDecoder().decode(metaBytes));
            const count = meta.count ?? 0;
            const estMemMB = Math.round(count * BYTES_PER_GAUSSIAN_ESTIMATE / (1024 * 1024));
            return { count, estMemMB };
        } finally {
            zipFs.close();
        }
    } catch {
        source?.close?.();
        return null;
    }
};

/**
 * Read a PLY file header to get the vertex count without loading the entire file.
 * Returns null if the file can't be read or isn't a valid PLY file.
 */
type PlySH4Info = {
    header: Uint8Array;
    sourceHeaderBytes: number;
    sourceRowBytes: number;
    targetRowBytes: number;
    prefixBytes: number;
    suffixOffset: number;
    suffixBytes: number;
};

const plyTypeBytes: Record<string, number> = {
    char: 1, uchar: 1, short: 2, ushort: 2,
    int: 4, uint: 4, float: 4, double: 8
};

const readPlyMeta = async (fileSystem: ReadFileSystem, filename: string): Promise<{ count: number; estMemMB: number; sh4?: PlySH4Info } | null> => {
    let source;
    try {
        source = await fileSystem.createSource(filename);
        try {
            // Read up to 64 KB for the header — large PLY files with many SH coefficients
            // can have headers exceeding 8 KB. If end_header is not found, we try larger
            // reads progressively to avoid loading the entire file unnecessarily.
            const HEADER_READ_SIZES = [8192, 32768, 65536];
            let header = '';
            let endIdx = -1;

            for (const readSize of HEADER_READ_SIZES) {
                if (source.size && source.size <= readSize) {
                    header = new TextDecoder().decode(await source.read().readAll());
                } else {
                    header = new TextDecoder().decode(await source.read(0, readSize).readAll());
                }
                endIdx = header.indexOf('end_header');
                if (endIdx >= 0) break;
                if (source.size && source.size <= readSize) break;  // already read whole file
            }

            if (endIdx < 0) {
                console.warn(`[import] PLY header not found in first ${HEADER_READ_SIZES[HEADER_READ_SIZES.length - 1] / 1024}KB of ${filename}`);
                return null;
            }

            const headerSection = header.substring(0, endIdx);
            const match = headerSection.match(/element\s+vertex\s+(\d+)/i);
            if (!match) return null;

            // Count properties to get accurate bytes-per-gaussian estimate
            const propertyMatches = headerSection.match(/\bproperty\b/g);
            const numProperties = propertyMatches ? propertyMatches.length : 14;

            const count = parseInt(match[1], 10);
            // Peak memory ≈ numProperties × count × 4 bytes × 2.5 (file copy + parsed + overhead)
            const estMemMB = Math.round(count * numProperties * BYTES_PER_PLY_PROPERTY * PEAK_MEMORY_FACTOR / (1024 * 1024));

            const headerBytes = endIdx + 'end_header'.length + (header[endIdx + 'end_header'.length] === '\r' ? 2 : 1);
            const lines = header.substring(0, headerBytes).split(/\r?\n/);
            const format = lines.find(line => line.startsWith('format '))?.split(/\s+/)[1];
            let inVertex = false;
            let vertexProperties: { line: string; name: string; bytes: number }[] = [];
            let vertexCount = 0;
            for (const line of lines) {
                const words = line.trim().split(/\s+/);
                if (words[0] === 'element') {
                    inVertex = words[1] === 'vertex';
                    if (inVertex) vertexCount = parseInt(words[2], 10);
                } else if (words[0] === 'property' && inVertex && words.length === 3) {
                    const size = plyTypeBytes[words[1]];
                    if (size) vertexProperties.push({ line, name: words[2], bytes: size });
                }
            }
            const restProperties = vertexProperties
                .map(property => property.name.match(/^f_rest_(\d+)$/))
                .filter((match): match is RegExpMatchArray => !!match)
                .map(match => parseInt(match[1], 10));
            const restCount = restProperties.length > 0 ? Math.max(...restProperties) + 1 : 0;
            let sh4: PlySH4Info | undefined;

            // PLY SH4 uses 72 rest coefficients. The renderer supports SH3's
            // first 45; expose a virtual PLY with those 45 fields retained.
            if (format === 'binary_little_endian' && restCount === 72 && vertexCount === count) {
                const indices = vertexProperties.map((property, index) => ({ ...property, index }));
                const sh4Indices = indices.filter(property => /^f_rest_\d+$/.test(property.name));
                const dropped = sh4Indices.filter(property => parseInt(property.name.slice(7), 10) >= 45);
                const keptPrefix = indices.filter(property => property.index < dropped[0]?.index);
                const keptSuffix = indices.filter(property => property.index > dropped[dropped.length - 1]?.index);
                const contiguous = sh4Indices.length === 72 && dropped.length === 27 &&
                    sh4Indices.every((property, index) => property.name === `f_rest_${index}`) &&
                    dropped.every((property, index) => parseInt(property.name.slice(7), 10) === index + 45) &&
                    dropped.every((property, index) => property.index === dropped[0].index + index);
                const vertexElementCount = lines.filter(line => line.startsWith('element ')).length;
                const allFloat = vertexProperties.every(property => property.line.startsWith('property float '));
                if (contiguous && allFloat && vertexElementCount === 1) {
                    const sourceRowBytes = vertexProperties.reduce((sum, property) => sum + property.bytes, 0);
                    const prefixBytes = keptPrefix.reduce((sum, property) => sum + property.bytes, 0);
                    const droppedBytes = dropped.reduce((sum, property) => sum + property.bytes, 0);
                    const suffixBytes = keptSuffix.reduce((sum, property) => sum + property.bytes, 0);
                    const newHeader = lines
                        .filter((line, index) => !(line.startsWith('property ') && dropped.some(property => property.line === line)))
                        .join('\n') + '\n';
                    sh4 = {
                        header: new TextEncoder().encode(newHeader),
                        sourceHeaderBytes: headerBytes,
                        sourceRowBytes,
                        targetRowBytes: sourceRowBytes - droppedBytes,
                        prefixBytes,
                        suffixOffset: prefixBytes + droppedBytes,
                        suffixBytes
                    };
                }
            }

            return { count, estMemMB, sh4 };
        } finally {
            source.close();
        }
    } catch {
        source?.close?.();
        return null;
    }
};

/**
 * Validate that GSplatData contains required properties.
 */
const validateGSplatData = (gsplatData: GSplatData): void => {
    const required = [
        'x', 'y', 'z',
        'scale_0', 'scale_1', 'scale_2',
        'rot_0', 'rot_1', 'rot_2', 'rot_3',
        'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity'
    ];

    const missing = required.filter(x => !gsplatData.getProp(x));
    if (missing.length > 0) {
        throw new Error(`This file does not contain gaussian splatting data. The following properties are missing: ${missing.join(', ')}`);
    }
};

// Read raw ChunkSources from a file (SOG/LCC/PLY). Used by loadLodDataTable
// and readLodMeta to share the file-reading logic with loadGSplatData.
const readSources = async (filename: string, fileSystem: ReadFileSystem) => {
    const inputFormat = getInputFormat(filename);
    const lowerFilename = filename.toLowerCase();

    if (inputFormat === 'sog' && lowerFilename.endsWith('.sog')) {
        const source = await fileSystem.createSource(filename);
        const zipFs = new ZipReadFileSystem(source);
        try {
            return {
                sources: await readFile({
                    filename: 'meta.json',
                    inputFormat: 'sog',
                    options: defaultOptions,
                    params: [],
                    fileSystem: zipFs
                }),
                zipFs
            };
        } catch (e) {
            zipFs.close();
            throw e;
        }
    }

    return {
        sources: await readFile({
            filename,
            inputFormat,
            options: defaultOptions,
            params: [],
            fileSystem
        }),
        zipFs: null as ZipReadFileSystem | null
    };
};

/**
 * Stream-load a specific LOD from a multi-LOD file (LCC/SOG) as a DataTable,
 * without going through the pickLod callback. Used for LOD switching and
 * LCC2 export to load other LODs on demand.
 */
const loadLodDataTable = async (
    filename: string,
    fileSystem: ReadFileSystem,
    lodIndex: number
): Promise<DataTable> => {
    const { sources, zipFs } = await readSources(filename, fileSystem);
    try {
        const source = sources[0];
        const pool = createChunkDataPool({ chunkSize: source.meta.chunkSize });
        try {
            const single = source.meta.numLods > 1 ?
                selectLod(source, lodIndex) :
                source;
            return await materializeToDataTable(single, pool);
        } finally {
            pool.destroy();
        }
    } finally {
        for (const s of sources) await s.close();
        if (zipFs) zipFs.close();
    }
};

/**
 * Open a specific LOD of a multi-LOD file as a lazy ChunkSource WITHOUT
 * materializing any gaussian data. The caller owns the returned source and
 * must call `close()` when done (closes the parent sources; `selectLod` views
 * close is a no-op).
 *
 * Used by the LCC2 export's streaming finest-LOD path, which gathers only the
 * rows each output .sog chunk needs instead of materializing the whole
 * N×59-column table (~9.7 GB at 43M splats → "Array buffer allocation failed").
 */
const openLodSource = async (
    filename: string,
    fileSystem: ReadFileSystem,
    lodIndex: number
): Promise<{ source: ChunkSource; close: () => Promise<void> }> => {
    const { sources, zipFs } = await readSources(filename, fileSystem);
    try {
        const source = sources[0];
        const single = source.meta.numLods > 1 ?
            selectLod(source, lodIndex) :
            source;
        return {
            source: single,
            close: async () => {
                for (const s of sources) await s.close();
                if (zipFs) zipFs.close();
            }
        };
    } catch (e) {
        for (const s of sources) await s.close();
        if (zipFs) zipFs.close();
        throw e;
    }
};

// f_rest column count per SH band count (mirrors splat-transform's
// SH_REST_COUNTS: 3 DC + {0,9,24,45} SH coefficients across RGB).
const SH_BAND_REST_COUNTS = [0, 9, 24, 45];

/**
 * Gather an arbitrary set of rows from a single-LOD ChunkSource into a
 * DataTable with the same column layout `materializeToDataTable` would produce
 * for those rows (source space, source SH layout, `other`-layer extras).
 * Rows are emitted in `indices` order; each row appears exactly once.
 *
 * Uses one gather `read` — the LCC reader range-reads only the requested
 * gaussians' records, so peak memory is bounded by `indices.length` instead of
 * the whole LOD. The pool must be created with `chunkSize >= indices.length`.
 */
const gatherSourceRowsToDataTable = async (
    src: ChunkSource,
    pool: ChunkDataPool,
    indices: Uint32Array
): Promise<DataTable> => {
    const { meta } = src;
    const N = indices.length;
    const want = (layer: ChunkLayer): boolean => meta.availableLayers.has(layer);
    const wantsPosition = want('position');
    const wantsGeometric = want('geometric');
    const wantsColor = want('color');
    const wantsOther = want('other') && meta.extraColumns.length > 0;
    const numRest = SH_BAND_REST_COUNTS[meta.shBands] ?? 0;
    const layouts = meta.layouts;

    const req: {
        lod: number; indices: Uint32Array; indexOffset: number; count: number;
        position?: ChunkData; geometric?: ChunkData; color?: ChunkData; other?: ChunkData;
    } = { lod: 0, indices, indexOffset: 0, count: N };
    const acquired: ChunkData[] = [];
    if (wantsPosition) {
        const c = pool.acquire('position', layouts.position!, N);
        req.position = c;
        acquired.push(c);
    }
    if (wantsGeometric) {
        const c = pool.acquire('geometric', layouts.geometric!, N);
        req.geometric = c;
        acquired.push(c);
    }
    if (wantsColor) {
        const c = pool.acquire('color', layouts.color!, N);
        req.color = c;
        acquired.push(c);
    }
    if (wantsOther) {
        const c = pool.acquire('other', layouts.other!, N);
        req.other = c;
        acquired.push(c);
    }

    try {
        await src.read(req);

        const columns: Column[] = [];
        if (wantsPosition) {
            const x = new Float32Array(N), y = new Float32Array(N), z = new Float32Array(N);
            const f32 = new Float32Array(req.position!.data, 0, N * 3);
            for (let i = 0; i < N; i++) {
                const s = i * 3;
                x[i] = f32[s]; y[i] = f32[s + 1]; z[i] = f32[s + 2];
            }
            columns.push(new Column('x', x), new Column('y', y), new Column('z', z));
        }
        if (wantsGeometric) {
            const rot0 = new Float32Array(N), rot1 = new Float32Array(N);
            const rot2 = new Float32Array(N), rot3 = new Float32Array(N);
            const scale0 = new Float32Array(N), scale1 = new Float32Array(N), scale2 = new Float32Array(N);
            const opacity = new Float32Array(N);
            const f32 = new Float32Array(req.geometric!.data, 0, N * 8);
            for (let i = 0; i < N; i++) {
                const s = i * 8;
                rot0[i] = f32[s]; rot1[i] = f32[s + 1]; rot2[i] = f32[s + 2]; rot3[i] = f32[s + 3];
                scale0[i] = f32[s + 4]; scale1[i] = f32[s + 5]; scale2[i] = f32[s + 6]; opacity[i] = f32[s + 7];
            }
            columns.push(
                new Column('rot_0', rot0), new Column('rot_1', rot1),
                new Column('rot_2', rot2), new Column('rot_3', rot3),
                new Column('scale_0', scale0), new Column('scale_1', scale1),
                new Column('scale_2', scale2), new Column('opacity', opacity)
            );
        }
        if (wantsColor) {
            const dc0 = new Float32Array(N), dc1 = new Float32Array(N), dc2 = new Float32Array(N);
            const restArrays: Float32Array[] = Array.from({ length: numRest }, () => new Float32Array(N));
            const stride = 3 + numRest;
            const f32 = new Float32Array(req.color!.data, 0, N * stride);
            for (let i = 0; i < N; i++) {
                const s = i * stride;
                dc0[i] = f32[s]; dc1[i] = f32[s + 1]; dc2[i] = f32[s + 2];
                for (let r = 0; r < numRest; r++) restArrays[r][i] = f32[s + 3 + r];
            }
            columns.push(new Column('f_dc_0', dc0), new Column('f_dc_1', dc1), new Column('f_dc_2', dc2));
            for (let r = 0; r < numRest; r++) columns.push(new Column(`f_rest_${r}`, restArrays[r]));
        }
        if (wantsOther) {
            const nExtras = meta.extraColumns.length;
            const f32 = new Float32Array(req.other!.data, 0, N * nExtras);
            const u32 = new Uint32Array(req.other!.data, 0, N * nExtras);
            for (let e = 0; e < nExtras; e++) {
                const extra = meta.extraColumns[e];
                const data = extra.type === 'float32' ? new Float32Array(N) : new Uint32Array(N);
                const src = extra.type === 'float32' ? f32 : u32;
                for (let i = 0; i < N; i++) data[i] = src[i * nExtras + e] as never;
                columns.push(new Column(extra.name, data));
            }
        }
        return new DataTable(columns, meta.transform);
    } finally {
        for (const c of acquired) c.release();
    }
};

/**
 * Stream-load a specific LOD from a multi-LOD file as a GSplatData ready for
 * editing, applying Morton reorder to match the initial import behavior.
 * Used by the LOD switcher (events.invoke('lod.switch')) to replace the
 * current splat's data with another LOD of the same source file.
 */
const loadLodGSplatData = async (
    filename: string,
    fileSystem: ReadFileSystem,
    lodIndex: number
): Promise<LoadResult> => {
    const dataTable = await loadLodDataTable(filename, fileSystem, lodIndex);

    // Match loadGSplatData's reorder behavior: skip for SOG/compressed PLY
    // (already Morton-sorted), apply for other formats.
    const lowerFilename = filename.toLowerCase();
    const inputFormat = getInputFormat(filename);
    const isCompressedPly = lowerFilename.endsWith('.compressed.ply');
    if (inputFormat !== 'sog' && !isCompressedPly) {
        const indices = new Uint32Array(dataTable.numRows);
        for (let i = 0; i < indices.length; i++) {
            indices[i] = i;
        }
        sortMortonOrder(dataTable, indices);
        dataTable.permuteRowsInPlace(indices);
    }

    return { gsplatData: dataTableToGSplatData(dataTable), transform: dataTable.transform };
};

/**
 * Read LOD metadata (per-LOD gaussian counts) from a multi-LOD file without
 * loading actual splat data. Returns null if the file cannot be read or is
 * not a multi-LOD format.
 */
const readLodMeta = async (
    filename: string,
    fileSystem: ReadFileSystem
): Promise<{ lodCounts: number[]; numLods: number } | null> => {
    try {
        const { sources, zipFs } = await readSources(filename, fileSystem);
        try {
            const meta = sources[0].meta;
            return {
                lodCounts: meta.lodCounts ? [...meta.lodCounts] : [meta.numGaussians ?? 0],
                numLods: meta.numLods ?? 1
            };
        } finally {
            for (const s of sources) await s.close();
            if (zipFs) zipFs.close();
        }
    } catch {
        return null;
    }
};

export {
    defaultLodIndex,
    dataTableToGSplatData,
    loadGSplatData,
    loadLodDataTable,
    loadLodGSplatData,
    loadSogDecimated,
    openLodSource,
    gatherSourceRowsToDataTable,
    readLodMeta,
    readSogMeta,
    readPlyMeta,
    validateGSplatData,
    SOGTooLargeError,
    getSOGCount,
    SOG_WARN_COUNT,
    SOG_BLOCK_COUNT,
    BYTES_PER_GAUSSIAN_ESTIMATE
};
