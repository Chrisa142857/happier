import {
    currentTranscriptPageCacheGeneration,
    type TranscriptPageCacheRecordV1,
    type TranscriptPageCacheStore,
} from './persistentTranscriptPageCache';

/**
 * File-backed transcript cache store for the native apps (iOS, Android). One JSON file per
 * stream plus a small index used to drop the least recently used streams. Rows are written as
 * the server sent them, so an E2EE session's content stays ciphertext on disk.
 *
 * The file system is injected so the store can be tested without a device.
 */
export type TranscriptCacheFileSystem = Readonly<{
    readText: (name: string) => Promise<string | null>;
    writeText: (name: string, text: string) => Promise<void>;
    remove: (name: string) => Promise<void>;
    /** Rename `from` to `to`; `to` does not exist. Without it the index is written in place. */
    rename?: (from: string, to: string) => Promise<void>;
    /** Names of the files present. Without it files the index lost are never found. */
    list?: () => Promise<string[]>;
}>;

type StoredFileV1 = Readonly<{ key: string; record: TranscriptPageCacheRecordV1 }>;

const INDEX_FILE = 'index.json';
/** The next index is written here first, then renamed over `index.json`. */
const INDEX_TEMP_FILE = 'index.next.json';
const STREAM_FILE_PATTERN = /^t-[0-9a-f]{16}\.json$/;

/** FNV-1a, two 32-bit lanes; the full key is stored in the file and checked on read. */
export function transcriptCacheFileName(key: string): string {
    let a = 0x811c9dc5;
    let b = 0x01000193 ^ key.length;
    for (let i = 0; i < key.length; i += 1) {
        const c = key.charCodeAt(i);
        a = Math.imul(a ^ c, 0x01000193) >>> 0;
        b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
    }
    return `t-${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}.json`;
}

function parseStored(raw: string | null, key: string): TranscriptPageCacheRecordV1 | null {
    if (raw === null) return null;
    try {
        const parsed = JSON.parse(raw) as StoredFileV1;
        if (!parsed || parsed.key !== key) return null;
        const record = parsed.record;
        return record && record.v === 1 && Array.isArray(record.rows) ? record : null;
    } catch {
        return null;
    }
}

/** Index entry per file: last use time and the stream key (to find a session's files). */
type IndexEntry = readonly [usedAt: number, key: string | null];

/** The index, or null when the text is missing or not an index (for example cut short by a crash). */
function parseIndex(raw: string | null): Record<string, IndexEntry> | null {
    if (raw === null) return null;
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const out: Record<string, IndexEntry> = {};
        for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'number') out[name] = [value, null];
            else if (Array.isArray(value) && typeof value[0] === 'number') out[name] = [value[0], typeof value[1] === 'string' ? value[1] : null];
        }
        return out;
    } catch {
        return null;
    }
}

/** A write failed because storage is full (IndexedDB quota, or a full disk on the device). */
export function isOutOfSpaceError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const { name, message } = error as { name?: unknown; message?: unknown };
    if (name === 'QuotaExceededError') return true;
    return typeof message === 'string' && /quota|no space|ENOSPC|disk full/i.test(message);
}

export function createFileTranscriptPageCacheStore(params: Readonly<{
    fs: TranscriptCacheFileSystem;
    maxStreams: number;
    now?: () => number;
}>): TranscriptPageCacheStore {
    const { fs, maxStreams } = params;
    const now = params.now ?? Date.now;
    // One JS thread, but reads and writes are async: chain operations per file so an update
    // always sees the result of the previous one.
    const chains = new Map<string, Promise<unknown>>();
    const serialize = <T>(name: string, run: () => Promise<T>): Promise<T> => {
        const previous = chains.get(name) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(run);
        chains.set(name, next);
        void next.finally(() => {
            if (chains.get(name) === next) chains.delete(name);
        }).catch(() => undefined);
        return next;
    };

    /** The stored index; a crash between removing `index.json` and the rename leaves only the temp file. */
    const loadIndex = async (): Promise<Record<string, IndexEntry> | null> => (
        parseIndex(await fs.readText(INDEX_FILE)) ?? (fs.rename ? parseIndex(await fs.readText(INDEX_TEMP_FILE)) : null)
    );
    const readIndex = async (): Promise<Record<string, IndexEntry>> => (await loadIndex()) ?? {};
    // Index changes take the cache generation their write started in. A logout clears the folder
    // at any await, and a later write would recreate it: so the generation is checked again right
    // before each step that writes, and once it changed nothing more is written.
    const isCleared = (generation: number) => generation !== currentTranscriptPageCacheGeneration();
    const writeIndex = async (index: Record<string, IndexEntry>, generation: number): Promise<void> => {
        const text = JSON.stringify(index);
        if (isCleared(generation)) return;
        if (!fs.rename) {
            await fs.writeText(INDEX_FILE, text);
            return;
        }
        // Never leave a half-written index.json: write a temp file, then swap it in.
        await fs.writeText(INDEX_TEMP_FILE, text);
        if (isCleared(generation)) {
            await fs.remove(INDEX_TEMP_FILE).catch(() => undefined);
            return;
        }
        await fs.remove(INDEX_FILE);
        if (isCleared(generation)) {
            await fs.remove(INDEX_TEMP_FILE).catch(() => undefined);
            return;
        }
        await fs.rename(INDEX_TEMP_FILE, INDEX_FILE);
    };

    // Once per store, before anything else: delete stream files that no index entry accounts for
    // (an index lost to a crash, or a stream written just before one). Nothing would evict them.
    let ready: Promise<void> | null = null;
    const whenReady = (): Promise<void> => {
        ready ??= serialize(INDEX_FILE, async () => {
            if (!fs.list) return;
            const index = await loadIndex();
            const known = new Set(Object.keys(index ?? {}));
            for (const name of await fs.list()) {
                if (STREAM_FILE_PATTERN.test(name) && !known.has(name)) await fs.remove(name).catch(() => undefined);
            }
        }).catch(() => undefined);
        return ready;
    };

    const touchIndex = (name: string, key: string, generation: number) => serialize(INDEX_FILE, async (): Promise<string[]> => {
        if (isCleared(generation)) return [];
        const index = await readIndex();
        index[name] = [now(), key];
        const entries = Object.entries(index).sort((left, right) => right[1][0] - left[1][0]);
        const dropped = entries.slice(maxStreams).map(([droppedName]) => droppedName);
        await writeIndex(Object.fromEntries(entries.slice(0, maxStreams)), generation);
        return dropped;
    });

    const dropFromIndex = (name: string, generation: number) => serialize(INDEX_FILE, async () => {
        if (isCleared(generation)) return;
        const index = await readIndex();
        if (!(name in index)) return;
        delete index[name];
        await writeIndex(index, generation);
    });

    const evictOldest = async (keepName: string, generation: number): Promise<number> => {
        const dropped = await serialize(INDEX_FILE, async (): Promise<string[]> => {
            if (isCleared(generation)) return [];
            const index = await readIndex();
            const others = Object.entries(index)
                .filter(([name]) => name !== keepName)
                .sort((left, right) => left[1][0] - right[1][0]);
            const drop = others.slice(0, Math.max(1, Math.ceil(others.length / 2))).map(([name]) => name);
            if (drop.length === 0) return drop;
            for (const name of drop) delete index[name];
            await writeIndex(index, generation).catch(() => undefined);
            return drop;
        });
        for (const name of dropped) {
            await serialize(name, () => fs.remove(name)).catch(() => undefined);
        }
        return dropped.length;
    };

    return {
        read: async (key) => {
            await whenReady();
            const name = transcriptCacheFileName(key);
            return serialize(name, async () => parseStored(await fs.readText(name), key));
        },
        update: async (key, update) => {
            await whenReady();
            const generation = currentTranscriptPageCacheGeneration();
            const name = transcriptCacheFileName(key);
            // `present` is whether the stream exists after the write; null when nothing was written.
            const write = () => serialize(name, async (): Promise<boolean | null> => {
                if (isCleared(generation)) return null;
                const current = parseStored(await fs.readText(name), key);
                // A logout during the read: writing now would recreate the cleared folder.
                if (isCleared(generation)) return null;
                const next = update(current);
                if (next === current) return null;
                if (next === null) await fs.remove(name);
                else await fs.writeText(name, JSON.stringify({ key, record: next } satisfies StoredFileV1));
                return next !== null;
            });
            let present: boolean | null;
            try {
                present = await write();
            } catch (error) {
                // Disk full: drop the least recently used half of the other streams, retry once.
                if (!isOutOfSpaceError(error) || (await evictOldest(name, generation)) === 0) throw error;
                present = await write();
            }
            // After a logout the folder is gone with the rest; do not write the index back.
            if (present === null || generation !== currentTranscriptPageCacheGeneration()) return;
            // The stream itself is written; an index write that fails (disk full) only delays its
            // eviction, and the next start deletes a file the index lost.
            if (!present) {
                await dropFromIndex(name, generation).catch(() => undefined);
                return;
            }
            const dropped = await touchIndex(name, key, generation).catch((): string[] => []);
            for (const droppedName of dropped) {
                await serialize(droppedName, () => fs.remove(droppedName)).catch(() => undefined);
            }
        },
        removeWhere: async (matches) => {
            await whenReady();
            const generation = currentTranscriptPageCacheGeneration();
            const removed = await serialize(INDEX_FILE, async () => {
                if (isCleared(generation)) return [];
                const index = await readIndex();
                const drop: string[] = [];
                for (const [name, entry] of Object.entries(index)) {
                    if (entry[1] !== null && matches(entry[1])) drop.push(name);
                }
                if (drop.length === 0) return drop;
                for (const name of drop) delete index[name];
                await writeIndex(index, generation);
                return drop;
            });
            for (const name of removed) {
                await serialize(name, () => fs.remove(name)).catch(() => undefined);
            }
        },
    };
}
