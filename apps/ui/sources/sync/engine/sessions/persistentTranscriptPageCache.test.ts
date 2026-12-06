import { beforeEach, describe, expect, it } from 'vitest';

import type { ApiMessage, ApiSessionMessagesResponse } from '@/sync/api/types/apiTypes';

import {
    coverageOfResponse,
    fetchTranscriptPageWithCache,
    mergeTranscriptPage,
    noteLiveTranscriptRow,
    readDescendingPageFromCache,
    REVALIDATE_TAIL_ROWS,
    resetChangedAfterSupportForTests,
    type TranscriptPageCacheRecordV1,
    type TranscriptPageCacheStore,
    type TranscriptPageRequest,
} from './persistentTranscriptPageCache';

/** Server clock: one minute between consecutive rows. */
const T0 = 1_800_000_000_000;
const at = (seq: number) => T0 + seq * 60_000;

function row(seq: number, text = `m${seq}`, updatedAt = at(seq)): ApiMessage {
    return {
        id: `id-${seq}`,
        seq,
        localId: null,
        sidechainId: null,
        content: { t: 'encrypted', c: text } as ApiMessage['content'],
        createdAt: at(seq),
        updatedAt,
    };
}

function memoryStore(): TranscriptPageCacheStore & { records: Map<string, TranscriptPageCacheRecordV1> } {
    const records = new Map<string, TranscriptPageCacheRecordV1>();
    return {
        records,
        read: async (key) => structuredClone(records.get(key) ?? null),
        update: async (key, update) => {
            const next = update(structuredClone(records.get(key) ?? null));
            if (next) records.set(key, structuredClone(next));
            else records.delete(key);
        },
    };
}

/** A fake server holding rows 1..n of the main stream, with the real paging rules. */
function fakeServer(initialRows: ApiMessage[], options: Readonly<{ supportsChangedAfter?: boolean }> = {}) {
    const supportsChangedAfter = options.supportsChangedAfter ?? true;
    let rows = initialRows.slice();
    const requests: string[] = [];
    const fetchNetwork = async (page: TranscriptPageRequest): Promise<ApiSessionMessagesResponse> => {
        requests.push(page.requestPath);
        const query = new URLSearchParams(page.requestPath.split('?')[1] ?? '');
        const limit = Number(query.get('limit') ?? 150);
        const afterSeq = query.get('afterSeq');
        const beforeSeq = query.get('beforeSeq');
        const changedAfter = query.get('changedAfter');
        if (afterSeq !== null && beforeSeq !== null && !(changedAfter !== null && supportsChangedAfter)) {
            // A stock server rejects the pair with 400, which the page fetch surfaces as a thrown error.
            throw new Error('400: beforeSeq and afterSeq are mutually exclusive');
        }
        if (changedAfter !== null && supportsChangedAfter) {
            const changed = rows
                .filter((r) => (beforeSeq === null || r.seq < Number(beforeSeq))
                    && (afterSeq === null || r.seq > Number(afterSeq))
                    && (r.updatedAt ?? r.createdAt) > Number(changedAfter))
                .sort((a, b) => a.seq - b.seq);
            return { messages: changed.slice(0, limit), hasMore: changed.length > limit, nextBeforeSeq: null, nextAfterSeq: null, changedAfter: Number(changedAfter) };
        }
        let selected: ApiMessage[];
        if (afterSeq !== null) {
            selected = rows.filter((r) => r.seq > Number(afterSeq)).sort((a, b) => a.seq - b.seq);
        } else {
            selected = rows
                .filter((r) => beforeSeq === null || r.seq < Number(beforeSeq))
                .sort((a, b) => b.seq - a.seq);
        }
        const hasMore = selected.length > limit;
        const messages = selected.slice(0, limit);
        const last = messages[messages.length - 1];
        return {
            messages,
            hasMore,
            nextBeforeSeq: afterSeq === null && hasMore && last ? last.seq : null,
            nextAfterSeq: afterSeq !== null && hasMore && last ? last.seq : null,
        };
    };
    return {
        fetchNetwork,
        requests,
        setRows: (next: ApiMessage[]) => { rows = next; },
        rows: () => rows,
    };
}

function range(from: number, to: number): ApiMessage[] {
    const out: ApiMessage[] = [];
    for (let seq = from; seq <= to; seq += 1) out.push(row(seq));
    return out;
}

const base = '/v1/sessions/s1/messages';

function initialPage(limit = 50): TranscriptPageRequest {
    return { direction: 'initial', requestPath: `${base}?scope=main&limit=${limit}`, scope: 'main' };
}

function olderPage(beforeSeq: number, limit = 50): TranscriptPageRequest {
    return {
        direction: 'older',
        requestPath: `${base}?scope=main&limit=${limit}&beforeSeq=${beforeSeq}`,
        scope: 'main',
        beforeSeq,
        limit,
    };
}

describe('persistent transcript page cache', () => {
    beforeEach(() => resetChangedAfterSupportForTests());

    it('derives coverage from each page shape', () => {
        expect(coverageOfResponse(`${base}?scope=main`, { messages: [row(9), row(8)], hasMore: true })).toEqual({ lo: 8, hi: Infinity });
        expect(coverageOfResponse(`${base}?scope=main`, { messages: [row(2), row(1)], hasMore: false })).toEqual({ lo: 0, hi: Infinity });
        expect(coverageOfResponse(`${base}?scope=main&beforeSeq=8`, { messages: [row(7)], hasMore: true })).toEqual({ lo: 7, hi: 7 });
        expect(coverageOfResponse(`${base}?scope=main&afterSeq=3`, { messages: [row(4), row(5)], hasMore: true })).toEqual({ lo: 4, hi: 5 });
        expect(coverageOfResponse(`${base}?scope=main&afterSeq=3`, { messages: [], hasMore: false })).toEqual({ lo: 4, hi: Infinity });
    });

    it('replaces rows inside the covered interval and keeps the rest', () => {
        const start = mergeTranscriptPage(null, range(10, 20), { lo: 10, hi: Infinity }, 1);
        const edited = row(15, 'edited', at(999));
        const next = mergeTranscriptPage(start, [edited, ...range(16, 22).slice(1)], { lo: 15, hi: Infinity }, 2);
        expect(next.lo).toBe(10);
        expect(next.hi).toBe(22);
        expect(next.rows.find((r) => r.seq === 15)?.content).toEqual(edited.content);
        expect(next.rows.map((r) => r.seq)).toEqual([10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22]);
    });

    it('starts a new record when a newer page is not contiguous, and skips an older one', () => {
        const start = mergeTranscriptPage(null, range(100, 110), { lo: 100, hi: 110 }, 1);
        const older = mergeTranscriptPage(start, range(10, 20), { lo: 10, hi: 20 }, 2);
        expect(older).toBe(start);
        const newer = mergeTranscriptPage(start, range(200, 210), { lo: 200, hi: Infinity }, 3);
        expect(newer.lo).toBe(200);
        expect(newer.hi).toBe(210);
        expect(newer.rows).toHaveLength(11);
    });

    it('builds a descending page only when the cache proves it complete', () => {
        const record = mergeTranscriptPage(null, range(51, 100), { lo: 51, hi: Infinity }, 1);
        const page = readDescendingPageFromCache(record, Infinity, 20);
        expect(page?.messages.map((r) => r.seq)[0]).toBe(100);
        expect(page?.messages).toHaveLength(20);
        expect(page?.hasMore).toBe(true);
        expect(page?.nextBeforeSeq).toBe(81);
        expect(readDescendingPageFromCache(record, 60, 20)).toBeNull();
        const fromStart = mergeTranscriptPage(null, range(1, 10), { lo: 0, hi: Infinity }, 1);
        const tail = readDescendingPageFromCache(fromStart, 5, 20);
        expect(tail?.messages.map((r) => r.seq)).toEqual([4, 3, 2, 1]);
        expect(tail?.hasMore).toBe(false);
        expect(tail?.nextBeforeSeq).toBeNull();
    });

    it('reopening a session fetches only the revalidated tail and new rows', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;

        const first = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(first.messages).toHaveLength(50);
        expect(server.requests).toHaveLength(1);

        server.setRows([...server.rows(), ...range(301, 305)]);
        const second = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(server.requests).toHaveLength(3);
        expect(server.requests[1]).toContain(`beforeSeq=${300 - REVALIDATE_TAIL_ROWS + 1}`);
        expect(server.requests[1]).toContain('afterSeq=250');
        expect(server.requests[1]).toContain('changedAfter=');
        expect(server.requests[2]).toContain(`afterSeq=${300 - REVALIDATE_TAIL_ROWS}`);
        expect(second.messages.map((r) => r.seq)).toEqual(range(256, 305).reverse().map((r) => r.seq));
        expect(second.hasMore).toBe(true);
        expect(second.nextBeforeSeq).toBe(256);
    });

    it('picks up an in-place edit inside the revalidated tail', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        server.setRows(server.rows().map((r) => (r.seq === 95 ? row(95, 'edited', at(500)) : r)));
        const again = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(again.messages.find((r) => r.seq === 95)?.content).toEqual(row(95, 'edited').content);
    });

    it('serves older pages from the cache once they were fetched', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests).toHaveLength(2);

        const cached = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests).toHaveLength(2);
        expect(cached.messages.map((r) => r.seq)[0]).toBe(250);
        expect(cached.messages).toHaveLength(50);
        expect(cached.nextBeforeSeq).toBe(201);
    });

    it('falls back to one latest page when too much is new', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        server.setRows(range(1, 1000));
        const page = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(page.messages[0]?.seq).toBe(1000);
        expect(server.requests[server.requests.length - 1]).toBe(initialPage().requestPath);
    });

    it('never caches filtered pages and survives a failing store', async () => {
        const server = fakeServer(range(1, 10));
        const store = memoryStore();
        await fetchTranscriptPageWithCache({
            sessionId: 's1',
            purpose: 'initial',
            page: { direction: 'initial', requestPath: `${base}?scope=main&role=user`, scope: 'main' },
            store,
            scopeKey: 'scope',
            fetchNetwork: server.fetchNetwork,
        });
        expect(store.records.size).toBe(0);

        const broken: TranscriptPageCacheStore = {
            read: async () => { throw new Error('boom'); },
            update: async () => { throw new Error('boom'); },
        };
        const page = await fetchTranscriptPageWithCache({
            sessionId: 's1', purpose: 'initial', page: initialPage(), store: broken, scopeKey: 'scope', fetchNetwork: server.fetchNetwork,
        });
        expect(page.messages).toHaveLength(10);
    });

    it('patches a cached row from a live update without extending coverage', async () => {
        const server = fakeServer(range(1, 10));
        const store = memoryStore();
        await fetchTranscriptPageWithCache({
            sessionId: 's1', purpose: 'initial', page: initialPage(), store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork,
        });
        await noteLiveTranscriptRow({ store, scopeKey: 'scope', sessionId: 's1', row: row(3, 'live', at(50)) });
        await noteLiveTranscriptRow({ store, scopeKey: 'scope', sessionId: 's1', row: row(99, 'unknown', at(50)) });
        const record = [...store.records.values()][0]!;
        expect(record.rows.find((r) => r.seq === 3)?.content).toEqual(row(3, 'live').content);
        expect(record.rows.some((r) => r.seq === 99)).toBe(false);
        expect(record.hi).toBe(10);
    });

    it('picks up an edit below the revalidated tail made while the app was closed', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });

        // Row 210 (far below the tail) is edited, then 40 new rows arrive.
        server.setRows([...server.rows().map((r) => (r.seq === 210 ? row(210, 'edited-210', at(400)) : r)), ...range(301, 340)]);
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        const before = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(before);
        expect(older.messages.find((r) => r.seq === 210)?.content).toEqual(row(210, 'edited-210').content);

        // A second reopen with nothing new asks only for edits after the newest one it saw.
        const reopenStart = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        const changedRequest = server.requests.slice(reopenStart).find((path) => path.includes('changedAfter='))!;
        expect(Number(new URLSearchParams(changedRequest.split('?')[1]).get('changedAfter'))).toBeGreaterThanOrEqual(at(340) - 5 * 60_000);
    });

    it('drops the device copy when the server ignores changedAfter, and stops asking', async () => {
        const server = fakeServer(range(1, 300), { supportsChangedAfter: false });
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        server.setRows(server.rows().map((r) => (r.seq === 260 ? row(260, 'edited-260', at(400)) : r)));

        const second = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(second.messages.find((r) => r.seq === 260)?.content).toEqual(row(260, 'edited-260').content);
        expect(server.requests[server.requests.length - 1]).toBe(initialPage().requestPath);

        const third = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(server.requests.slice(third)).toEqual([initialPage().requestPath]);
    });

    it('drops the device copy when a stock server rejects the edit check, and stops asking', async () => {
        const server = fakeServer(range(1, 300), { supportsChangedAfter: false });
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope-stock', fetchNetwork: server.fetchNetwork } as const;
        // Two pages, so the device copy starts above seq 1 and the edit check sends afterSeq with beforeSeq.
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect([...store.records.values()][0]!.lo).toBeGreaterThanOrEqual(1);
        server.setRows(server.rows().map((r) => (r.seq === 260 ? row(260, 'edited-260', at(400)) : r)));

        const second = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(second.messages.find((r) => r.seq === 260)?.content).toEqual(row(260, 'edited-260').content);
        expect(server.requests[server.requests.length - 1]).toBe(initialPage().requestPath);

        const third = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(server.requests.slice(third)).toEqual([initialPage().requestPath]);
    });

    it('pages through many edited rows and keeps the device copy', async () => {
        const server = fakeServer(range(1, 600));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        server.setRows(server.rows().map((r) => row(r.seq, `re-${r.seq}`, at(5000))));
        const count = server.requests.length;
        const page = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        expect(page.messages.every((r) => (r.content as { c: string }).c.startsWith('re-'))).toBe(true);
        const sent = server.requests.slice(count);
        expect(sent.filter((p) => p.includes('changedAfter='))).toHaveLength(3);
        expect(sent).not.toContain(initialPage(500).requestPath);
    });

    it('refetches instead of patching when too many rows changed', async () => {
        const server = fakeServer(range(1, 1200));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(701, 500) });
        expect([...store.records.values()][0]!.rows.length).toBe(1000);
        server.setRows(server.rows().map((r) => row(r.seq, `re-${r.seq}`, at(5000))));
        const page = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        expect(page.messages.every((r) => (r.content as { c: string }).c.startsWith('re-'))).toBe(true);
        expect(server.requests[server.requests.length - 1]).toBe(initialPage(500).requestPath);
    });

    it('ignores a corrupted or unmarked record and refetches', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        const key = [...store.records.keys()][0]!;

        const good = store.records.get(key)!;
        store.records.set(key, { ...good, rows: [...good.rows, { id: 7 } as unknown as ApiMessage] });
        const afterCorrupt = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(afterCorrupt.messages).toHaveLength(50);
        expect(server.requests[server.requests.length - 1]).toBe(initialPage().requestPath);
        expect(store.records.get(key)!.rows.every((r) => typeof r.id === 'string')).toBe(true);

        const { changedAt: _dropped, ...unmarked } = store.records.get(key)!;
        store.records.set(key, unmarked);
        const count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(server.requests.slice(count)).toEqual([initialPage().requestPath]);
        expect(store.records.get(key)!.changedAt).toBe(at(100));
    });

    it('keeps the catch-up pages when too much is new and stays usable afterwards', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        server.setRows(range(1, 420));
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        const record = [...store.records.values()][0]!;
        // 51..420 stays one contiguous stretch: the two catch-up pages plus the latest page.
        expect(record.lo).toBe(51);
        expect(record.rows.map((r) => r.seq)).toEqual(range(51, 420).map((r) => r.seq));

        const count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(server.requests.slice(count).every((path) => path.includes('changedAfter=') || path.includes('afterSeq='))).toBe(true);
    });
});

describe('persistent transcript page cache: harder edge cases', () => {
    beforeEach(() => resetChangedAfterSupportForTests());
    const text = (r: ApiMessage) => (r.content as { c: string }).c;

    it('keeps a very large session to the newest rows, contiguous, and still answers reopens', async () => {
        const server = fakeServer(range(1, 3000));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        for (let beforeSeq = 2501; beforeSeq > 1; beforeSeq -= 500) {
            await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(beforeSeq, 500) });
        }
        const record = [...store.records.values()][0]!;
        expect(record.rows.length).toBe(1500);
        expect(record.lo).toBe(1501);
        expect(record.atStart).toBe(false);
        expect(record.rows.every((r, i) => r.seq === record.lo + i)).toBe(true);

        // A page below the kept rows comes from the network, and is correct.
        const count = server.requests.length;
        const deep = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(1001, 50) });
        expect(deep.messages.map((r) => r.seq)).toEqual(range(951, 1000).map((r) => r.seq).reverse());
        expect(server.requests.length).toBe(count + 1);

        server.setRows(range(1, 3010));
        const reopened = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        expect(reopened.messages[0]!.seq).toBe(3010);
        expect(reopened.messages).toHaveLength(500);
        expect(server.requests.slice(count + 1).every((p) => p.includes('afterSeq=') || p.includes('changedAfter='))).toBe(true);
    });

    it('trims a stream whose rows are too big to store, keeping the newest', async () => {
        const big = 'x'.repeat(20_000);
        const server = fakeServer(range(1, 500).map((r) => row(r.seq, `${r.seq}:${big}`)));
        const store = memoryStore();
        const page = await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage(500) });
        expect(page.messages).toHaveLength(500);
        const record = [...store.records.values()][0]!;
        expect(JSON.stringify(record.rows).length).toBeLessThanOrEqual(8_000_000);
        expect(record.rows[record.rows.length - 1]!.seq).toBe(500);
        expect(record.lo).toBe(record.rows[0]!.seq);
        expect(record.atStart).toBe(false);
    });

    it('does not vouch for rows another window added while a reopen was running', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        let release!: () => void;
        let reached!: () => void;
        const reachedGate = new Promise<void>((resolve) => { reached = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let gated = false;
        const gatedFetch = async (page: TranscriptPageRequest) => {
            if (gated && page.requestPath.includes('changedAfter=')) {
                gated = false;
                reached();
                await gate;
            }
            return server.fetchNetwork(page);
        };
        const common = { sessionId: 's1', store, scopeKey: 'scope' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage(150) });
        expect([...store.records.values()][0]!.lo).toBe(151);

        // Window A starts a reopen and stops at the edit check.
        gated = true;
        const windowA = fetchTranscriptPageWithCache({ ...common, fetchNetwork: gatedFetch, purpose: 'initial', page: initialPage(150) });
        await reachedGate;
        // Window B scrolls up meanwhile; then row 120 is edited, and much later a new row arrives.
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(151, 50) });
        expect([...store.records.values()][0]!.lo).toBe(101);
        server.setRows([
            ...server.rows().map((r) => (r.seq === 120 ? row(120, 'edited-120', at(301)) : r)),
            row(301, 'm301', at(320)),
        ]);
        release();
        await windowA;

        // The next open must still find the edit to row 120 and serve it from the device.
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage(150) });
        const count = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(151, 50) });
        expect(server.requests.length).toBe(count);
        expect(older.messages.find((r) => r.seq === 120)).toBeDefined();
        expect(text(older.messages.find((r) => r.seq === 120)!)).toBe('edited-120');
    });

    it('leaves the device copy as it was when the network fails mid-reopen, and recovers next time', async () => {
        const server = fakeServer(range(1, 200));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage(150) });
        const before = structuredClone([...store.records.values()][0]!);
        server.setRows([...server.rows(), ...range(201, 210)]);
        const offline = async (page: TranscriptPageRequest) => {
            if (page.requestPath.includes('afterSeq=') && !page.requestPath.includes('changedAfter=')) throw new TypeError('Network request failed');
            return server.fetchNetwork(page);
        };
        await expect(fetchTranscriptPageWithCache({ ...common, fetchNetwork: offline, purpose: 'initial', page: initialPage(150) })).rejects.toThrow('Network request failed');
        expect([...store.records.values()][0]).toEqual(before);
        const page = await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage(150) });
        expect(page.messages[0]!.seq).toBe(210);
        expect(page.messages).toHaveLength(150);
    });

    it('does not depend on the device clock', async () => {
        for (const deviceNow of [0, T0 + 10 * 365 * 86_400_000]) {
            resetChangedAfterSupportForTests();
            const server = fakeServer(range(1, 200));
            const store = memoryStore();
            const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, now: () => deviceNow } as const;
            await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(150) });
            server.setRows(server.rows().map((r) => (r.seq === 60 ? row(60, 'edited-60', at(250)) : r)));
            await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(150) });
            const record = [...store.records.values()][0]!;
            expect(text(record.rows.find((r) => r.seq === 60)!)).toBe('edited-60');
        }
    });

    it('ignores a record written by a newer cache version and replaces it', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        const key = [...store.records.keys()][0]!;
        store.records.set(key, { ...store.records.get(key)!, v: 2, rows: [{ future: true }] } as unknown as TranscriptPageCacheRecordV1);
        const count = server.requests.length;
        const page = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        expect(page.messages).toHaveLength(50);
        expect(server.requests.slice(count)).toEqual([initialPage().requestPath]);
        expect(store.records.get(key)!.v).toBe(1);
    });

    it('keeps each signed-in account apart on one device', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        const base = { sessionId: 's1', store, fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...base, scopeKey: 'server|account-a', purpose: 'initial', page: initialPage() });
        const count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...base, scopeKey: 'server|account-b', purpose: 'initial', page: initialPage() });
        expect(server.requests.slice(count)).toEqual([initialPage().requestPath]);
        expect(store.records.size).toBe(2);
    });

    it('still answers when the device storage refuses every write', async () => {
        const server = fakeServer(range(1, 100));
        const full: TranscriptPageCacheStore = {
            read: async () => null,
            update: async () => { throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); },
        };
        const page = await fetchTranscriptPageWithCache({ sessionId: 's1', store: full, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        expect(page.messages).toHaveLength(50);
    });
});
