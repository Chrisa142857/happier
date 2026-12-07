import { Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiMessage } from '@/sync/api/types/apiTypes';

/** In-memory IndexedDB stand-in that refuses a write past a byte budget, as a full quota does. */
const disk = vi.hoisted(() => ({ records: new Map<string, string>(), limit: Infinity }));
vi.mock('@/sync/domains/state/browserRecordStorage', () => {
    const size = () => [...disk.records.values()].reduce((sum, value) => sum + value.length, 0);
    return {
        readBrowserRecord: async (key: string) => disk.records.get(key),
        listBrowserRecordKeys: async (prefix: string) => [...disk.records.keys()].filter((key) => key.startsWith(prefix)),
        deleteBrowserRecord: async (key: string) => { disk.records.delete(key); },
        updateBrowserRecord: async <T,>(key: string, update: (current: string | undefined) => { value: string | undefined; result: T }) => {
            const next = update(disk.records.get(key));
            if (next.value !== undefined) {
                const grows = next.value.length - (disk.records.get(key)?.length ?? 0);
                if (size() + grows > disk.limit) throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
                disk.records.set(key, next.value);
            } else {
                disk.records.delete(key);
            }
            return next.result;
        },
    };
});

import { buildTranscriptStreamCacheKey, mergeTranscriptPage } from './persistentTranscriptPageCache';
import { createFileTranscriptPageCacheStore, type TranscriptCacheFileSystem } from './persistentTranscriptPageCacheFileStore';
import { resolveTranscriptPageCacheStore } from './persistentTranscriptPageCacheStore';

function rows(count: number, size: number): ApiMessage[] {
    return Array.from({ length: count }, (_, i) => ({
        id: `id-${i + 1}`,
        seq: i + 1,
        localId: null,
        sidechainId: null,
        content: { t: 'encrypted', c: 'x'.repeat(size) } as ApiMessage['content'],
        createdAt: i + 1,
        updatedAt: i + 1,
    }));
}
const record = () => mergeTranscriptPage(null, rows(10, 1000), { lo: 0, hi: Infinity }, 0);
const key = (sessionId: string) => buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId, scope: 'main' });

describe('transcript cache when device storage is full', () => {
    const originalOs = Platform.OS;
    beforeEach(() => {
        (Platform as { OS: string }).OS = 'web';
        disk.records.clear();
        disk.limit = Infinity;
    });
    afterEach(() => {
        (Platform as { OS: string }).OS = originalOs;
        vi.useRealTimers();
    });

    it('web: drops the least recently used streams and keeps writing', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const store = resolveTranscriptPageCacheStore()!;
        for (let i = 0; i < 6; i += 1) {
            vi.setSystemTime(1_000 + i);
            await store.update(key(`s${i}`), () => record());
        }
        disk.limit = [...disk.records.values()].reduce((sum, value) => sum + value.length, 0) + 100;
        vi.setSystemTime(2_000);
        await store.update(key('new'), () => record());
        expect(await store.read(key('new'))).not.toBeNull();
        expect(await store.read(key('s0'))).toBeNull();
        expect(await store.read(key('s5'))).not.toBeNull();
    });

    it('web: a write that is refused for another reason is not retried and evicts nothing', async () => {
        const store = resolveTranscriptPageCacheStore()!;
        await store.update(key('a'), () => record());
        await expect(store.update(key('b'), () => { throw new Error('boom'); })).rejects.toThrow('boom');
        expect(await store.read(key('a'))).not.toBeNull();
    });

    it('phone: drops the least recently used stream files when the disk is full', async () => {
        const files = new Map<string, string>();
        let limit = Infinity;
        const fs: TranscriptCacheFileSystem = {
            readText: async (name) => files.get(name) ?? null,
            writeText: async (name, text) => {
                const used = [...files.entries()].filter(([n]) => n !== name).reduce((sum, [, v]) => sum + v.length, 0);
                if (used + text.length > limit) throw new Error('ENOSPC: no space left on device');
                files.set(name, text);
            },
            remove: async (name) => { files.delete(name); },
        };
        let clock = 1_000;
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 50, now: () => clock++ });
        for (let i = 0; i < 6; i += 1) await store.update(key(`s${i}`), () => record());
        limit = [...files.values()].reduce((sum, value) => sum + value.length, 0) + 200;
        await store.update(key('new'), () => record());
        expect(await store.read(key('new'))).not.toBeNull();
        expect(await store.read(key('s0'))).toBeNull();
        expect(await store.read(key('s5'))).not.toBeNull();
    });
});
