import type { TranscriptPageCacheRecordV1, TranscriptPageCacheStore } from './persistentTranscriptPageCache';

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
}>;

type StoredFileV1 = Readonly<{ key: string; record: TranscriptPageCacheRecordV1 }>;

const INDEX_FILE = 'index.json';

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

function parseIndex(raw: string | null): Record<string, IndexEntry> {
    if (raw === null) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const out: Record<string, IndexEntry> = {};
        for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'number') out[name] = [value, null];
            else if (Array.isArray(value) && typeof value[0] === 'number') out[name] = [value[0], typeof value[1] === 'string' ? value[1] : null];
        }
        return out;
    } catch {
        return {};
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

    const touchIndex = (name: string, key: string) => serialize(INDEX_FILE, async () => {
        const index = parseIndex(await fs.readText(INDEX_FILE));
        index[name] = [now(), key];
        const entries = Object.entries(index).sort((left, right) => right[1][0] - left[1][0]);
        const dropped = entries.slice(maxStreams).map(([droppedName]) => droppedName);
        await fs.writeText(INDEX_FILE, JSON.stringify(Object.fromEntries(entries.slice(0, maxStreams))));
        return dropped;
    });

    const evictOldest = async (keepName: string): Promise<number> => {
        const dropped = await serialize(INDEX_FILE, async () => {
            const index = parseIndex(await fs.readText(INDEX_FILE));
            const others = Object.entries(index)
                .filter(([name]) => name !== keepName)
                .sort((left, right) => left[1][0] - right[1][0]);
            const drop = others.slice(0, Math.max(1, Math.ceil(others.length / 2))).map(([name]) => name);
            if (drop.length === 0) return drop;
            for (const name of drop) delete index[name];
            await fs.writeText(INDEX_FILE, JSON.stringify(index)).catch(() => undefined);
            return drop;
        });
        for (const name of dropped) {
            await serialize(name, () => fs.remove(name)).catch(() => undefined);
        }
        return dropped.length;
    };

    return {
        read: async (key) => {
            const name = transcriptCacheFileName(key);
            return serialize(name, async () => parseStored(await fs.readText(name), key));
        },
        update: async (key, update) => {
            const name = transcriptCacheFileName(key);
            const write = () => serialize(name, async () => {
                const current = parseStored(await fs.readText(name), key);
                const next = update(current);
                if (next === current) return false;
                if (next === null) await fs.remove(name);
                else await fs.writeText(name, JSON.stringify({ key, record: next } satisfies StoredFileV1));
                return true;
            });
            let changed: boolean;
            try {
                changed = await write();
            } catch (error) {
                // Disk full: drop the least recently used half of the other streams, retry once.
                if (!isOutOfSpaceError(error) || (await evictOldest(name)) === 0) throw error;
                changed = await write();
            }
            if (!changed) return;
            const dropped = await touchIndex(name, key);
            for (const droppedName of dropped) {
                await serialize(droppedName, () => fs.remove(droppedName)).catch(() => undefined);
            }
        },
        removeWhere: async (matches) => {
            const removed = await serialize(INDEX_FILE, async () => {
                const index = parseIndex(await fs.readText(INDEX_FILE));
                const drop: string[] = [];
                for (const [name, entry] of Object.entries(index)) {
                    if (entry[1] !== null && matches(entry[1])) drop.push(name);
                }
                if (drop.length === 0) return drop;
                for (const name of drop) delete index[name];
                await fs.writeText(INDEX_FILE, JSON.stringify(index));
                return drop;
            });
            for (const name of removed) {
                await serialize(name, () => fs.remove(name)).catch(() => undefined);
            }
        },
    };
}
