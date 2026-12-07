import { IDBObjectStore } from 'fake-indexeddb';
import { Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiMessage } from '@/sync/api/types/apiTypes';
import { clearBrowserRecords, listBrowserRecords } from '@/sync/domains/state/browserRecordStorage';

import {
    buildTranscriptStreamCacheKey,
    discardTranscriptPageCacheWrites,
    forgetSessionTranscriptRows,
    mergeTranscriptPage,
} from './persistentTranscriptPageCache';
import { MAX_CACHED_STREAMS, resolveTranscriptPageCacheStore } from './persistentTranscriptPageCacheStore';

function row(seq: number): ApiMessage {
    return {
        id: `id-${seq}`,
        seq,
        localId: null,
        sidechainId: null,
        content: { t: 'encrypted', c: `c${seq}` } as ApiMessage['content'],
        createdAt: seq,
        updatedAt: seq,
    };
}

const record = () => mergeTranscriptPage(null, [row(1), row(2)], { lo: 0, hi: Infinity }, 0);
const key = (sessionId: string) => buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId, scope: 'main' });

describe('browser (IndexedDB) transcript cache store', () => {
    const originalOs = Platform.OS;
    beforeEach(async () => {
        (Platform as { OS: string }).OS = 'web';
        await clearBrowserRecords();
    });
    afterEach(async () => {
        (Platform as { OS: string }).OS = originalOs;
        localStorage.removeItem('happier.transcriptPageCache');
        await clearBrowserRecords();
        vi.useRealTimers();
    });

    it('is used on web and can be switched off', () => {
        expect(resolveTranscriptPageCacheStore()).not.toBeNull();
        localStorage.setItem('happier.transcriptPageCache', '0');
        expect(resolveTranscriptPageCacheStore()).toBeNull();
    });

    it('keeps at most MAX_CACHED_STREAMS streams, dropping the least recently used', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const store = resolveTranscriptPageCacheStore()!;
        for (let i = 0; i < MAX_CACHED_STREAMS + 3; i += 1) {
            vi.setSystemTime(1_000 + i);
            await store.update(key(`s${i}`), () => record());
        }
        const records = await listBrowserRecords('transcript-page-cache:v1:');
        expect(records.size).toBe(MAX_CACHED_STREAMS);
        expect(await store.read(key('s0'))).toBeNull();
        expect(await store.read(key('s2'))).toBeNull();
        expect(await store.read(key('s3'))).not.toBeNull();
    });

    it('forgets a deleted session and keeps the others', async () => {
        const store = resolveTranscriptPageCacheStore()!;
        await store.update(key('a'), () => record());
        await store.update(key('b'), () => record());
        await forgetSessionTranscriptRows(store, 'a');
        expect(await store.read(key('a'))).toBeNull();
        expect(await store.read(key('b'))).not.toBeNull();
    });

    it('ignores a stored value that is not JSON', async () => {
        const store = resolveTranscriptPageCacheStore()!;
        const { writeBrowserRecord } = await import('@/sync/domains/state/browserRecordStorage');
        await writeBrowserRecord(`transcript-page-cache:v1:${key('a')}`, '{"v":1,"rows":[');
        expect(await store.read(key('a'))).toBeNull();
    });

    it('does not write when an update changes nothing', async () => {
        const store = resolveTranscriptPageCacheStore()!;
        await store.update(key('a'), () => record());
        const put = vi.spyOn(IDBObjectStore.prototype, 'put');
        try {
            await store.update(key('a'), (current) => current);
            await store.update(key('missing'), (current) => current);
            expect(put).not.toHaveBeenCalled();
        } finally {
            put.mockRestore();
        }
    });

    it('takes a deleted stream out of the index', async () => {
        const store = resolveTranscriptPageCacheStore()!;
        await store.update(key('a'), () => record());
        await store.update(key('b'), () => record());
        await store.update(key('a'), () => null);
        const index = (await listBrowserRecords('transcript-page-cache:v1-index')).get('transcript-page-cache:v1-index')!;
        expect(Object.keys(JSON.parse(index))).toEqual([key('b')]);
    });

    it('writes no index after a logout that happens once the index transaction has started', async () => {
        const store = resolveTranscriptPageCacheStore()!;
        const realGet = IDBObjectStore.prototype.get;
        const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, query: IDBValidKey | IDBKeyRange) {
            if (query === 'transcript-page-cache:v1-index') discardTranscriptPageCacheWrites();
            return realGet.call(this, query);
        });
        try {
            await store.update(key('a'), () => record());
        } finally {
            spy.mockRestore();
        }
        const index = await listBrowserRecords('transcript-page-cache:v1-index');
        expect(index.size).toBe(0);
    });
});
