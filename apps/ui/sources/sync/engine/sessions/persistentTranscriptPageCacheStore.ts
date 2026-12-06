import { Platform } from 'react-native';

import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { serverAccountScopeKeySuffix } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { deleteBrowserRecord, readBrowserRecord, updateBrowserRecord } from '@/sync/domains/state/browserRecordStorage';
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

function parseIndex(raw: string | undefined): Record<string, number> {
    if (raw === undefined) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, number> : {};
    } catch {
        return {};
    }
}

async function touchIndex(key: string, present: boolean): Promise<void> {
    const evicted = await updateBrowserRecord(INDEX_KEY, (raw) => {
        const index = parseIndex(raw);
        if (present) index[key] = Date.now();
        else delete index[key];
        const entries = Object.entries(index).sort((left, right) => right[1] - left[1]);
        const keep = entries.slice(0, MAX_CACHED_STREAMS);
        const drop = entries.slice(MAX_CACHED_STREAMS).map(([droppedKey]) => droppedKey);
        return { value: JSON.stringify(Object.fromEntries(keep)), result: drop };
    });
    for (const droppedKey of evicted) {
        await deleteBrowserRecord(RECORD_PREFIX + droppedKey).catch(() => undefined);
    }
}

/** Drop the least recently used half (at least one) of the streams other than `keepKey`. */
async function evictOldestStreams(keepKey: string): Promise<number> {
    const dropped = await updateBrowserRecord(INDEX_KEY, (raw) => {
        const index = parseIndex(raw);
        const others = Object.entries(index)
            .filter(([key]) => key !== keepKey)
            .sort((left, right) => left[1] - right[1]);
        const drop = others.slice(0, Math.max(1, Math.ceil(others.length / 2))).map(([key]) => key);
        for (const key of drop) delete index[key];
        return { value: JSON.stringify(index), result: drop };
    });
    for (const key of dropped) {
        await deleteBrowserRecord(RECORD_PREFIX + key).catch(() => undefined);
    }
    return dropped.length;
}

const browserTranscriptPageCacheStore: TranscriptPageCacheStore = {
    read: async (key) => parseRecord(await readBrowserRecord(RECORD_PREFIX + key)),
    update: async (key, update) => {
        const generation = currentTranscriptPageCacheGeneration();
        // `present` is whether the stream exists after the write; null when nothing was written.
        const write = () => updateBrowserRecord(RECORD_PREFIX + key, (raw) => {
            const current = parseRecord(raw);
            const next = update(current);
            if (next === current) return { value: raw, result: null };
            return { value: next ? JSON.stringify(next) : undefined, result: next !== null };
        });
        let present: boolean | null;
        try {
            present = await write();
        } catch (error) {
            // Storage full: drop the least recently used half of the other streams, then retry once.
            if (!isOutOfSpaceError(error) || (await evictOldestStreams(key)) === 0) throw error;
            present = await write();
        }
        // After a logout the index is gone with the rest; do not write it back.
        if (present === null || generation !== currentTranscriptPageCacheGeneration()) return;
        await touchIndex(key, present).catch(() => undefined);
    },
    removeWhere: async (matches) => {
        const removed = await updateBrowserRecord(INDEX_KEY, (raw) => {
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
