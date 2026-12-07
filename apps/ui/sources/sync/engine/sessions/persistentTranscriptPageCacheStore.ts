import { Platform } from 'react-native';

import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { serverAccountScopeKeySuffix } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import {
    deleteBrowserRecord,
    listBrowserRecordKeys,
    readBrowserRecord,
    updateBrowserRecord,
} from '@/sync/domains/state/browserRecordStorage';
import { readRegisteredStorageState } from '@/sync/domains/state/storageStateReaderBridge';

import {
    currentTranscriptPageCacheGeneration,
    type TranscriptPageCacheRecordV1,
    type TranscriptPageCacheStore,
} from './persistentTranscriptPageCache';
import { createFileTranscriptPageCacheStore, isOutOfSpaceError } from './persistentTranscriptPageCacheFileStore';
import {
    createExpoTranscriptCacheFileSystem,
    MAX_CACHED_STREAMS_NATIVE,
} from './persistentTranscriptPageCacheNativeFiles';

const RECORD_PREFIX = 'transcript-page-cache:v1:';
const INDEX_KEY = 'transcript-page-cache:v1-index';
/** Most streams kept on one device; the least recently used are dropped first. */
export const MAX_CACHED_STREAMS = 60;
/**
 * Most stored JSON, in characters, of all streams together on one browser; the least recently
 * used streams are dropped first. The cache shares its IndexedDB store and the origin's quota with
 * drafts and the pending outbox, so it stays well below what browsers grant an origin: about
 * 48 MB as UTF-8, up to twice that where the browser stores strings as UTF-16.
 */
export const MAX_CACHED_JSON_CHARS = 48_000_000;
const browserLimits = { streams: MAX_CACHED_STREAMS, chars: MAX_CACHED_JSON_CHARS };

/** Tests: smaller limits, so the budget can be reached without writing tens of megabytes. */
export function setBrowserTranscriptCacheLimitsForTests(limits: Readonly<{ streams?: number; chars?: number }> | null): void {
    browserLimits.streams = limits?.streams ?? MAX_CACHED_STREAMS;
    browserLimits.chars = limits?.chars ?? MAX_CACHED_JSON_CHARS;
}
/** A record no index entry accounts for is deleted at startup only when older than this, */
const ORPHAN_MIN_AGE_MS = 60_000;
/**
 * The cache can always be fetched again, so its writes do not wait for the disk: a crash may lose
 * the last few, which leaves an older record whose `changedAt` the next edit check starts from.
 */
const CACHE_WRITE = { durability: 'relaxed' } as const;
/** `localStorage.setItem('happier.transcriptPageCache', '0')` turns the cache off on this browser (web only). */
const DISABLE_FLAG = 'happier.transcriptPageCache';

function isDisabledByFlag(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(DISABLE_FLAG) === '0';
    } catch {
        return false;
    }
}

function parseRecord(raw: string | undefined): TranscriptPageCacheRecordV1 | null {
    if (raw === undefined) return null;
    try {
        const parsed = JSON.parse(raw) as TranscriptPageCacheRecordV1;
        return parsed && parsed.v === 1 && Array.isArray(parsed.rows) ? parsed : null;
    } catch {
        return null;
    }
}

/** Index entry per stream: last use time, and its stored JSON length (null: not known yet). */
type IndexEntry = readonly [usedAt: number, chars: number | null];

function parseIndex(raw: string | undefined): Record<string, IndexEntry> {
    if (raw === undefined) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const out: Record<string, IndexEntry> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            // Earlier builds stored the use time alone.
            if (typeof value === 'number' && Number.isFinite(value)) out[key] = [value, null];
            else if (Array.isArray(value) && typeof value[0] === 'number' && Number.isFinite(value[0])) {
                out[key] = [value[0], typeof value[1] === 'number' && Number.isFinite(value[1]) ? value[1] : null];
            }
        }
        return out;
    } catch {
        return {};
    }
}

/**
 * Split the index into the streams kept and the keys dropped: the most recently used first, up to
 * MAX_CACHED_STREAMS streams and MAX_CACHED_JSON_CHARS characters. `keepKey` (the stream just
 * written) is always kept. A stream whose size is not known yet counts as empty.
 */
function applyIndexBudget(index: Record<string, IndexEntry>, keepKey: string | null): { kept: Record<string, IndexEntry>; dropped: string[] } {
    const entries = Object.entries(index).sort((left, right) => {
        if (left[0] === keepKey) return -1;
        if (right[0] === keepKey) return 1;
        return right[1][0] - left[1][0];
    });
    const kept: Record<string, IndexEntry> = {};
    const dropped: string[] = [];
    let count = 0;
    let chars = 0;
    for (const [key, entry] of entries) {
        const size = entry[1] ?? 0;
        if (dropped.length > 0 || (count > 0 && (count >= browserLimits.streams || chars + size > browserLimits.chars))) {
            dropped.push(key);
            continue;
        }
        kept[key] = entry;
        count += 1;
        chars += size;
    }
    return { kept, dropped };
}

async function deleteStreamRecords(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
        await deleteBrowserRecord(RECORD_PREFIX + key, CACHE_WRITE).catch(() => undefined);
    }
}

/**
 * `chars` is the stored JSON length of the stream after the write, or null when it was deleted.
 * `generation` is the cache generation the write started in; after a logout nothing is written.
 */
async function touchIndex(key: string, chars: number | null, generation: number): Promise<void> {
    const evicted = await updateBrowserRecord(INDEX_KEY, (raw): { value: string | undefined; result: string[] } => {
        // Checked inside the index transaction: a logout that cleared storage since the stream
        // write must not get an index entry back.
        if (generation !== currentTranscriptPageCacheGeneration()) return { value: raw, result: [] };
        const index = parseIndex(raw);
        if (chars !== null) index[key] = [Date.now(), chars];
        else delete index[key];
        const { kept, dropped } = applyIndexBudget(index, chars !== null ? key : null);
        return { value: JSON.stringify(kept), result: dropped };
    }, CACHE_WRITE);
    await deleteStreamRecords(evicted);
}

/** Drop the least recently used half (at least one) of the streams other than `keepKey`. */
async function evictOldestStreams(keepKey: string, generation: number): Promise<number> {
    const dropped = await updateBrowserRecord(INDEX_KEY, (raw): { value: string | undefined; result: string[] } => {
        if (generation !== currentTranscriptPageCacheGeneration()) return { value: raw, result: [] };
        const index = parseIndex(raw);
        const others = Object.entries(index)
            .filter(([key]) => key !== keepKey)
            .sort((left, right) => left[1][0] - right[1][0]);
        const drop = others.slice(0, Math.max(1, Math.ceil(others.length / 2))).map(([key]) => key);
        for (const key of drop) delete index[key];
        return { value: JSON.stringify(index), result: drop };
    }, CACHE_WRITE);
    await deleteStreamRecords(dropped);
    return dropped.length;
}

/**
 * Once per page load, before the first cache operation: delete stream records that no index
 * entry accounts for, drop index entries whose record is gone, learn the size of entries written
 * by earlier builds, and apply the size budget. Orphans come from an index write that failed, a
 * record delete that failed, or a crash between the record and the index transaction; nothing
 * else would ever delete them. A record younger than ORPHAN_MIN_AGE_MS is left alone: another
 * tab may have written it and not yet its index entry.
 */
async function sweepBrowserCache(): Promise<void> {
    const generation = currentTranscriptPageCacheGeneration();
    const startedAt = Date.now();
    const snapshot = parseIndex(await readBrowserRecord(INDEX_KEY));
    const stored = new Set((await listBrowserRecordKeys(RECORD_PREFIX)).map((key) => key.slice(RECORD_PREFIX.length)));
    for (const key of stored) {
        if (key in snapshot) continue;
        await updateBrowserRecord(RECORD_PREFIX + key, (raw) => {
            const record = parseRecord(raw);
            const touchedAt = record && typeof record.touchedAt === 'number' ? record.touchedAt : -Infinity;
            return touchedAt > startedAt - ORPHAN_MIN_AGE_MS ? { value: raw, result: undefined } : { value: undefined, result: undefined };
        }, CACHE_WRITE).catch(() => undefined);
    }
    const sizes = new Map<string, number>();
    for (const [key, entry] of Object.entries(snapshot)) {
        if (entry[1] !== null || !stored.has(key)) continue;
        const raw = await readBrowserRecord(RECORD_PREFIX + key).catch(() => undefined);
        if (raw !== undefined) sizes.set(key, raw.length);
    }
    const dropped = await updateBrowserRecord(INDEX_KEY, (raw): { value: string | undefined; result: string[] } => {
        if (generation !== currentTranscriptPageCacheGeneration()) return { value: raw, result: [] };
        const index = parseIndex(raw);
        for (const [key, entry] of Object.entries(index)) {
            const seen = snapshot[key];
            // Unchanged since the snapshot and its record was not listed: the record is gone.
            if (seen && seen[0] === entry[0] && !stored.has(key)) delete index[key];
            else if (entry[1] === null && sizes.has(key)) index[key] = [entry[0], sizes.get(key)!];
        }
        const { kept, dropped: over } = applyIndexBudget(index, null);
        return { value: JSON.stringify(kept), result: over };
    }, CACHE_WRITE);
    await deleteStreamRecords(dropped);
}

let browserReady: Promise<void> | null = null;
function whenBrowserCacheReady(): Promise<void> {
    browserReady ??= sweepBrowserCache().catch(() => undefined);
    return browserReady;
}

/** Tests: run the startup sweep again on the next operation. */
export function resetBrowserTranscriptCacheSweepForTests(): void {
    browserReady = null;
}

/**
 * Another browser record (a draft, the pending outbox) could not be written because the origin's
 * storage quota is full: delete every transcript cache record, which can all be fetched again,
 * so the caller can retry once. True when anything was deleted. Never throws.
 */
export async function releaseTranscriptPageCacheBrowserStorage(error: unknown): Promise<boolean> {
    if (!isOutOfSpaceError(error) || typeof indexedDB === 'undefined') return false;
    try {
        const keys = await listBrowserRecordKeys(RECORD_PREFIX);
        // The index goes first, so no entry outlives its record.
        await deleteBrowserRecord(INDEX_KEY).catch(() => undefined);
        let deleted = 0;
        for (const key of keys) {
            try {
                await deleteBrowserRecord(key);
                deleted += 1;
            } catch {
                // Try the others.
            }
        }
        return deleted > 0;
    } catch {
        return false;
    }
}

const browserTranscriptPageCacheStore: TranscriptPageCacheStore = {
    read: async (key) => {
        await whenBrowserCacheReady();
        return parseRecord(await readBrowserRecord(RECORD_PREFIX + key));
    },
    update: async (key, update) => {
        await whenBrowserCacheReady();
        const generation = currentTranscriptPageCacheGeneration();
        // The stored JSON length after the write (null when the stream was deleted); undefined
        // when nothing was written.
        const write = () => updateBrowserRecord(RECORD_PREFIX + key, (raw): { value: string | undefined; result: number | null | undefined } => {
            if (generation !== currentTranscriptPageCacheGeneration()) return { value: raw, result: undefined };
            const current = parseRecord(raw);
            const next = update(current);
            if (next === current) return { value: raw, result: undefined };
            const value = next ? JSON.stringify(next) : undefined;
            return { value, result: value === undefined ? null : value.length };
        }, CACHE_WRITE);
        let chars: number | null | undefined;
        try {
            chars = await write();
        } catch (error) {
            // Storage full: drop the least recently used half of the other streams, then retry once.
            if (!isOutOfSpaceError(error) || (await evictOldestStreams(key, generation)) === 0) throw error;
            chars = await write();
        }
        // After a logout the index is gone with the rest; do not write it back.
        if (chars === undefined || generation !== currentTranscriptPageCacheGeneration()) return;
        await touchIndex(key, chars, generation).catch(() => undefined);
    },
    removeWhere: async (matches) => {
        await whenBrowserCacheReady();
        const generation = currentTranscriptPageCacheGeneration();
        const removed = await updateBrowserRecord(INDEX_KEY, (raw): { value: string | undefined; result: string[] } => {
            if (generation !== currentTranscriptPageCacheGeneration()) return { value: raw, result: [] };
            const index = parseIndex(raw);
            const drop = Object.keys(index).filter(matches);
            for (const key of drop) delete index[key];
            return { value: JSON.stringify(index), result: drop };
        });
        for (const key of removed) {
            await deleteBrowserRecord(RECORD_PREFIX + key).catch(() => undefined);
        }
    },
};

let nativeStore: TranscriptPageCacheStore | null | undefined;

function resolveNativeStore(): TranscriptPageCacheStore | null {
    if (nativeStore !== undefined) return nativeStore;
    const fs = createExpoTranscriptCacheFileSystem();
    nativeStore = fs ? createFileTranscriptPageCacheStore({ fs, maxStreams: MAX_CACHED_STREAMS_NATIVE }) : null;
    return nativeStore;
}

/** IndexedDB on web, one file per stream in the app's cache directory on iOS and Android. */
export function resolveTranscriptPageCacheStore(): TranscriptPageCacheStore | null {
    if (isDisabledByFlag()) return null;
    if (Platform.OS === 'ios' || Platform.OS === 'android') return resolveNativeStore();
    if (Platform.OS !== 'web') return null;
    if (typeof indexedDB === 'undefined') return null;
    return browserTranscriptPageCacheStore;
}

/** The server this device's state says a session lives on, when it names one. */
function readSessionServerId(sessionId: string): string | null {
    const state = readRegisteredStorageState();
    if (!state) return null;
    const direct = state.sessions?.[sessionId]?.serverId;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    for (const [serverId, items] of Object.entries(state.sessionListViewDataByServerId ?? {})) {
        if (!Array.isArray(items)) continue;
        if (items.some((item) => item?.type === 'session' && item.session.id === sessionId)) return serverId.trim() || null;
    }
    return null;
}

/**
 * Rows are kept per server and account, so a different sign-in never sees them. With a session,
 * null when that session's requests go to a server other than the active one (see
 * `resolvePreferredServerIdForSessionId`): the key would name the wrong server, so no cache.
 */
export function resolveTranscriptPageCacheScopeKey(sessionId?: string): string | null {
    const scope = getActiveServerAccountScope();
    if (!scope) return null;
    if (sessionId !== undefined) {
        const sessionServerId = readSessionServerId(sessionId);
        if (sessionServerId && !areServerProfileIdentifiersEquivalent(sessionServerId, scope.serverId)) return null;
    }
    return serverAccountScopeKeySuffix(scope);
}
