import { describe, expect, it, vi } from 'vitest';

import type { ApiMessage } from '@/sync/api/types/apiTypes';
import type { TranscriptPageCacheRecordV1 } from '@/sync/engine/sessions/persistentTranscriptPageCache';

/** A device copy holding the whole session, with an old version of row 1. */
const device = vi.hoisted(() => ({
    records: new Map<string, unknown>(),
    reads: 0,
    writes: 0,
}));

vi.mock('@/sync/engine/sessions/persistentTranscriptPageCacheStore', () => ({
    resolveTranscriptPageCacheStore: () => ({
        read: async (key: string) => {
            device.reads += 1;
            return structuredClone(device.records.get(key) ?? null);
        },
        update: async (key: string, update: (current: unknown) => unknown) => {
            const current = structuredClone(device.records.get(key) ?? null);
            const next = update(current);
            if (next === current) return;
            device.writes += 1;
            device.records.set(key, next);
        },
    }),
    resolveTranscriptPageCacheScopeKey: () => 'scope',
}));

const makeMessage = (seq: number, text: string, updatedAt = seq): ApiMessage => ({
    id: `m${seq}`, seq, localId: null, createdAt: seq, updatedAt, sidechainId: null,
    content: { t: 'plain', v: { role: 'user', content: { type: 'text', text } } } as ApiMessage['content'],
});

describe('transcript export and the device cache', () => {
    it('reads every page from the server and leaves the device copy alone', async () => {
        const { buildTranscriptStreamCacheKey } = await import('@/sync/engine/sessions/persistentTranscriptPageCache');
        const { exportTranscript } = await import('./sessionMessagesApi');
        const stale: TranscriptPageCacheRecordV1 = {
            v: 1,
            rows: [makeMessage(1, 'truncated rep'), makeMessage(2, 'Message 2'), makeMessage(3, 'Message 3')],
            lo: 0,
            hi: 3,
            atStart: true,
            touchedAt: 0,
            changedAt: 3,
        };
        device.records.set(buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 's', scope: 'all' }), stale);

        const paths: string[] = [];
        const request = async (path: string) => {
            paths.push(path);
            return Response.json(paths.length === 1
                ? { messages: [makeMessage(3, 'Message 3'), makeMessage(2, 'Message 2')], hasMore: true, nextBeforeSeq: 2 }
                : { messages: [makeMessage(1, 'Full reply', 10)], hasMore: false, nextBeforeSeq: null });
        };
        const transcript = await exportTranscript({
            sessionId: 's', format: 'json', encryptionMode: 'plain', request, getSessionEncryption: () => null,
        });
        expect(JSON.parse(transcript).map((message: { text: string }) => message.text))
            .toEqual(['Full reply', 'Message 2', 'Message 3']);
        expect(paths).toEqual(['/v1/sessions/s/messages?scope=all', '/v1/sessions/s/messages?scope=all&beforeSeq=2']);
        expect(device.reads).toBe(0);
        expect(device.writes).toBe(0);
    });
});
