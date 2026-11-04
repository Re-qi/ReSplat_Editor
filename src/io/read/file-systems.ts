/**
 * File system implementations for reading splat data from various sources.
 */

import {
    BufferedReadStream,
    ReadFileSystem,
    ReadStream,
    ReadSource,
    UrlReadFileSystem
} from '@playcanvas/splat-transform';

type SH4PlyInfo = {
    header: Uint8Array;
    sourceHeaderBytes: number;
    sourceRowBytes: number;
    targetRowBytes: number;
    prefixBytes: number;
    suffixOffset: number;
    suffixBytes: number;
};

class SH3PlyReadStream extends ReadStream {
    private position: number;
    private readonly end: number;

    constructor(
        private source: ReadSource,
        private info: SH4PlyInfo,
        start: number,
        end: number
    ) {
        super(end - start);
        this.position = start;
        this.end = end;
    }

    async pull(target: Uint8Array): Promise<number> {
        if (target.length === 0 || this.position >= this.end) return 0;
        let written = 0;

        if (this.position < this.info.header.length) {
            const count = Math.min(target.length, this.info.header.length - this.position, this.end - this.position);
            target.set(this.info.header.subarray(this.position, this.position + count), 0);
            this.position += count;
            written += count;
        }

        while (written < target.length && this.position < this.end) {
            const payloadPosition = this.position - this.info.header.length;
            const rowIndex = Math.floor(payloadPosition / this.info.targetRowBytes);
            const rowOffset = payloadPosition % this.info.targetRowBytes;
            const bytesNeeded = Math.min(target.length - written, this.end - this.position);
            const rowsNeeded = Math.ceil((rowOffset + bytesNeeded) / this.info.targetRowBytes);
            const sourceStart = this.info.sourceHeaderBytes + rowIndex * this.info.sourceRowBytes;
            const sourceEnd = sourceStart + rowsNeeded * this.info.sourceRowBytes;
            const raw = await this.source.read(sourceStart, sourceEnd).readAll();
            const rowsAvailable = Math.floor(raw.length / this.info.sourceRowBytes);
            if (rowsAvailable === 0) break;

            let sourceRow = 0;
            let sourceOffset = rowOffset;
            while (sourceRow < rowsAvailable && written < target.length && this.position < this.end) {
                const rowStart = sourceRow * this.info.sourceRowBytes;
                const copySegment = (projectedStart: number, sourceStart: number, segmentBytes: number) => {
                    if (sourceOffset >= projectedStart + segmentBytes || written >= target.length || this.position >= this.end) return;
                    const offset = Math.max(0, sourceOffset - projectedStart);
                    const count = Math.min(segmentBytes - offset, target.length - written, this.end - this.position);
                    target.set(raw.subarray(rowStart + sourceStart + offset, rowStart + sourceStart + offset + count), written);
                    written += count;
                    this.position += count;
                    sourceOffset += count;
                };

                copySegment(0, 0, this.info.prefixBytes);
                copySegment(this.info.prefixBytes, this.info.suffixOffset, this.info.suffixBytes);
                sourceRow++;
                sourceOffset = 0;
            }
        }

        this.bytesRead += written;
        return written;
    }

    close(): void {
        // The parent transformed source owns the underlying file source.
    }
}

class SH3PlyReadSource implements ReadSource {
    readonly size: number;
    readonly seekable = true;

    constructor(private source: ReadSource, private info: SH4PlyInfo) {
        this.size = info.header.length + Math.floor((source.size! - info.sourceHeaderBytes) / info.sourceRowBytes) * info.targetRowBytes;
    }

    read(start = 0, end = this.size): ReadStream {
        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));
        return new SH3PlyReadStream(this.source, this.info, clampedStart, clampedEnd);
    }

    close(): void {
        this.source.close();
    }
}

/** Read-only PLY view that removes SH4's 27 coefficients above the SH3 renderer limit. */
class SH3PlyReadFileSystem implements ReadFileSystem {
    constructor(private fileSystem: ReadFileSystem, private filename: string, private info: SH4PlyInfo) { }

    async createSource(filename: string): Promise<ReadSource> {
        const source = await this.fileSystem.createSource(filename);
        if (filename.toLowerCase() !== this.filename.toLowerCase()) return source;
        return new SH3PlyReadSource(source, this.info);
    }
}

const createSH3PlyReadFileSystem = (fileSystem: ReadFileSystem, filename: string, info: SH4PlyInfo): ReadFileSystem =>
    new SH3PlyReadFileSystem(fileSystem, filename, info);

// Read blob in 4MB chunks to balance async overhead vs memory usage
const BLOB_CHUNK_SIZE = 4 * 1024 * 1024;

/** Chunk size for caching — balances allocation count vs memory waste */
const CACHE_CHUNK_SIZE = 64 * 1024 * 1024;

/**
 * ReadStream that transparently caches all bytes passing through it.
 * Used to collect compressed data for instant re-save while streaming
 * to the decompressor — avoids a separate read pass.
 *
 * Accumulates data into 64MB chunks (matching the previous batch-read
 * approach) to minimize ArrayBuffer allocation count and avoid memory
 * fragmentation that triggers "Array buffer allocation failed".
 */
class TeeReadStream extends ReadStream {
    private inner: ReadStream;
    private chunks: Uint8Array[];
    private buf: Uint8Array;
    private offset = 0;

    constructor(inner: ReadStream, chunks: Uint8Array[]) {
        super(inner.expectedSize);
        this.inner = inner;
        this.chunks = chunks;
        this.buf = new Uint8Array(CACHE_CHUNK_SIZE);
    }

    async pull(target: Uint8Array): Promise<number> {
        const n = await this.inner.pull(target);
        if (n > 0) {
            this.bytesRead += n;
            let srcOffset = 0;
            while (srcOffset < n) {
                const space = CACHE_CHUNK_SIZE - this.offset;
                const copy = Math.min(n - srcOffset, space);
                this.buf.set(target.subarray(srcOffset, srcOffset + copy), this.offset);
                this.offset += copy;
                srcOffset += copy;
                if (this.offset >= CACHE_CHUNK_SIZE) {
                    this.chunks.push(this.buf);
                    this.buf = new Uint8Array(CACHE_CHUNK_SIZE);
                    this.offset = 0;
                }
            }
        }
        return n;
    }

    close(): void {
        if (this.offset > 0) {
            this.chunks.push(this.buf.subarray(0, this.offset));
        }
        this.inner.close();
    }
}

/**
 * ReadStream that decompresses data on-the-fly using browser DecompressionStream.
 * Avoids loading the entire decompressed file into memory.
 */
class DecompressingReadStream extends ReadStream {
    private reader: ReadableStreamDefaultReader<Uint8Array>;
    private currentChunk: Uint8Array | null = null;
    private chunkOffset = 0;
    private done = false;

    constructor(compressedSource: ReadSource, algo: string) {
        // size is unknown when decompressing
        super(undefined);

        const ds = new DecompressionStream(algo as any);
        const dsWriter = ds.writable.getWriter();
        const dsReader = ds.readable.getReader();

        this.reader = dsReader;

        // feed compressed data into the decompression stream in the background
        const feed = (async () => {
            const stream = compressedSource.read();
            const buf = new Uint8Array(BLOB_CHUNK_SIZE);
            while (true) {
                const bytesRead = await stream.pull(buf);
                if (bytesRead === 0) break;
                await dsWriter.write(buf.subarray(0, bytesRead) as unknown as ArrayBuffer);
                this.bytesRead += bytesRead;
            }
            await dsWriter.close();
        })();

        // store the feed promise so errors propagate
        this._feedPromise = feed;
    }

    private _feedPromise: Promise<void>;

    async pull(target: Uint8Array): Promise<number> {
        if (this.done) return 0;

        let totalWritten = 0;

        while (totalWritten < target.length) {
            // if we have a partially consumed chunk, use it first
            if (this.currentChunk && this.chunkOffset < this.currentChunk.length) {
                const remaining = this.currentChunk.length - this.chunkOffset;
                const toCopy = Math.min(remaining, target.length - totalWritten);
                target.set(this.currentChunk.subarray(this.chunkOffset, this.chunkOffset + toCopy), totalWritten);
                this.chunkOffset += toCopy;
                totalWritten += toCopy;
                continue;
            }

            // read next decompressed chunk
            const { done, value } = await this.reader.read();
            if (done) {
                this.done = true;
                break;
            }

            this.currentChunk = value;
            this.chunkOffset = 0;
        }

        return totalWritten;
    }
}

/**
 * ReadStream implementation for reading from Blob/File.
 */
class BlobReadStream extends ReadStream {
    private blob: Blob;
    private offset: number;
    private end: number;

    constructor(blob: Blob, start: number, end: number) {
        super(end - start);
        this.blob = blob;
        this.offset = start;
        this.end = end;
    }

    async pull(target: Uint8Array): Promise<number> {
        const remaining = this.end - this.offset;
        if (remaining <= 0) {
            return 0;
        }

        const bytesToRead = Math.min(target.length, remaining);
        const slice = this.blob.slice(this.offset, this.offset + bytesToRead);
        const arrayBuffer = await slice.arrayBuffer();
        target.set(new Uint8Array(arrayBuffer));
        this.offset += bytesToRead;
        this.bytesRead += bytesToRead;
        return bytesToRead;
    }
}

/**
 * ReadSource implementation for Blob/File.
 */
class BlobReadSource implements ReadSource {
    readonly size: number;
    readonly seekable: boolean = true;

    private blob: Blob;
    private closed: boolean = false;

    constructor(blob: Blob) {
        this.blob = blob;
        this.size = blob.size;
    }

    read(start: number = 0, end: number = this.size): ReadStream {
        if (this.closed) {
            throw new Error('Source has been closed');
        }

        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));

        // Wrap with BufferedReadStream to reduce async overhead from blob reads
        const raw = new BlobReadStream(this.blob, clampedStart, clampedEnd);
        return new BufferedReadStream(raw, BLOB_CHUNK_SIZE);
    }

    close(): void {
        this.closed = true;
    }
}

/**
 * ReadSource that transparently decompresses data from a compressed source.
 * Streams decompression to avoid loading the entire decompressed file into memory.
 */
class DecompressingReadSource implements ReadSource {
    readonly size: number = 0;  // unknown size after decompression
    readonly seekable: boolean = false;

    private compressedSource: ReadSource;
    private algo: string;

    constructor(compressedSource: ReadSource, algo: string) {
        this.compressedSource = compressedSource;
        this.algo = algo;
    }

    read(): ReadStream {
        return new BufferedReadStream(
            new DecompressingReadStream(this.compressedSource, this.algo),
            BLOB_CHUNK_SIZE
        );
    }

    close(): void {
        this.compressedSource.close();
    }
}

/**
 * ReadFileSystem for reading from browser File/Blob objects.
 * Used for drag & drop and file picker scenarios.
 */
class BlobReadFileSystem implements ReadFileSystem {
    private files: Map<string, Blob> = new Map();

    /**
     * Add a file to the file system.
     */
    set(name: string, blob: Blob): void {
        this.files.set(name.toLowerCase(), blob);
    }

    /**
     * Get a file by name.
     */
    get(name: string): Blob | undefined {
        return this.files.get(name.toLowerCase());
    }

    createSource(filename: string): Promise<ReadSource> {
        const blob = this.files.get(filename.toLowerCase());
        if (!blob) {
            return Promise.reject(new Error(`File not found: ${filename}`));
        }
        return Promise.resolve(new BlobReadSource(blob));
    }
}

/**
 * ReadFileSystem that combines URL-based loading with local file storage.
 * Used for multi-file formats (SOG, LCC) where some files may be local
 * and others may need to be fetched from URLs.
 */
class MappedReadFileSystem implements ReadFileSystem {
    private blobFs: BlobReadFileSystem;
    private urlFs: UrlReadFileSystem;

    constructor(baseUrl?: string) {
        this.blobFs = new BlobReadFileSystem();
        this.urlFs = new UrlReadFileSystem(baseUrl);
    }

    /**
     * Add a local file.
     */
    addFile(name: string, blob: Blob): void {
        this.blobFs.set(name, blob);
    }

    async createSource(filename: string): Promise<ReadSource> {
        // First check if we have a local blob
        const localBlob = this.blobFs.get(filename);
        if (localBlob) {
            return new BlobReadSource(localBlob);
        }

        // Fall back to URL loading
        return await this.urlFs.createSource(filename);
    }
}

// Maximum bytes fetched per fs:readRange IPC call. Keeps single-transfer
// buffers small while streaming GB-scale LCC files on demand.
const IPC_READ_CHUNK = 8 * 1024 * 1024;

/**
 * ReadStream that pulls byte ranges from a local file over Electron IPC
 * (fs:readRange) instead of HTTP fetch — immune to system proxy / network
 * stack issues that break UrlReadFileSystem on localhost.
 */
class ElectronFileReadStream extends ReadStream {
    private pos: number;
    private closed = false;
    constructor(
        private api: { readRange: (filePath: string, pos: number, len: number) => Promise<Uint8Array> },
        private filePath: string,
        private start: number,
        private end: number
    ) {
        super(end - start);
        this.pos = start;
    }

    async pull(target: Uint8Array): Promise<number> {
        if (this.closed || this.pos >= this.end) return 0;
        const maxBytes = Math.min(target.length, this.end - this.pos, IPC_READ_CHUNK);
        if (maxBytes <= 0) return 0;
        const data = await this.api.readRange(this.filePath, this.pos, maxBytes);
        if (!data || data.byteLength === 0) return 0;
        const n = Math.min(data.byteLength, target.length);
        target.set(data.subarray(0, n), 0);
        this.pos += n;
        this.bytesRead += n;
        return n;
    }

    async readAll(): Promise<Uint8Array> {
        const out = new Uint8Array(this.end - this.start);
        let off = 0;
        while (off < out.length) {
            const n = await this.pull(out.subarray(off));
            if (n === 0) break;
            off += n;
        }
        return out.subarray(0, off);
    }

    close(): void {
        this.closed = true;
    }
}

/**
 * ReadSource backed by Electron IPC byte-range reads of a local file.
 * Size comes from fs:stat; seeks are serviced by fs:readRange.
 */
class ElectronFileReadSource implements ReadSource {
    size: number;
    seekable = true;
    private closed = false;

    constructor(private api: { readRange: (filePath: string, pos: number, len: number) => Promise<Uint8Array> }, private filePath: string, size: number) {
        this.size = size;
    }

    read(start?: number, end?: number): ReadStream {
        if (this.closed) {
            throw new Error('Source has been closed');
        }
        const s = start ?? 0;
        const e = end ?? this.size;
        return new ElectronFileReadStream(this.api, this.filePath, s, e);
    }

    close(): void {
        this.closed = true;
    }
}

// Create a seekable source for an arbitrary Electron-local file. Project
// loading uses this for a temporary decompressed PLY, avoiding multi-GB Blob
// and ArrayBuffer copies in the renderer.
const createElectronFileReadSource = async (filePath: string): Promise<ReadSource> => {
    const api = (window as any).electronAPI;
    if (!api?.isElectron) {
        throw new Error('Electron local file source is unavailable outside Electron');
    }
    const stat = await api.fileSize(filePath);
    if (!stat || typeof stat.size !== 'number') {
        throw new Error(`File not found: ${filePath}`);
    }
    return new ElectronFileReadSource(api, filePath, stat.size);
};

/**
 * ReadFileSystem for Electron local LCC/LCC2/SSOG containers: sibling payload
 * files are read from disk via IPC byte-range requests, keeping GB-scale
 * data.bin/shcoef.bin out of renderer memory AND out of Chromium's network
 * stack (which system proxies can break for localhost fetch).
 */
class ElectronLccReadFileSystem implements ReadFileSystem {
    private blobFs: BlobReadFileSystem;
    private api: { readRange: (filePath: string, pos: number, len: number) => Promise<Uint8Array>; fileSize: (filePath: string) => Promise<{ size: number }> };

    constructor(private dirPath: string) {
        this.blobFs = new BlobReadFileSystem();
        this.api = (window as any).electronAPI;
    }

    addFile(name: string, blob: Blob): void {
        this.blobFs.set(name, blob);
    }

    async createSource(filename: string): Promise<ReadSource> {
        const blob = this.blobFs.get(filename);
        if (blob) {
            return new BlobReadSource(blob);
        }
        const rel = filename.replace(/^[\\/]+/, '');
        const abs = `${this.dirPath.replace(/[\\/]+$/, '')}/${rel}`;
        const stat = await this.api.fileSize(abs);
        if (!stat || typeof stat.size !== 'number') {
            throw new Error(`File not found: ${abs}`);
        }
        return new ElectronFileReadSource(this.api, abs, stat.size);
    }

    close(): void { }
}

export {
    BlobReadSource,
    createElectronFileReadSource,
    DecompressingReadSource,
    ElectronLccReadFileSystem,
    MappedReadFileSystem,
    createSH3PlyReadFileSystem,
    TeeReadStream
};
