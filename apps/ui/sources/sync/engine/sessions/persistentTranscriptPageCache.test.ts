import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiMessage, ApiSessionMessagesResponse } from '@/sync/api/types/apiTypes';

import {
    applyLiveTranscriptRows,
    coverageOfResponse,
    discardTranscriptPageCacheWrites,
    fetchTranscriptPageWithCache,
    flushLiveTranscriptRows,
    LIVE_ROW_FLUSH_DELAY_MS,
    LIVE_ROW_FLUSH_MAX_DELAY_MS,
    isTranscriptStreamEditCheckedThisRun,
    markTranscriptCacheEditChecksStale,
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
            // A stock server rejects the pair with 400; the page fetch throws with `httpStatus`.
            throw Object.assign(new Error('400: beforeSeq and afterSeq are mutually exclusive'), { httpStatus: 400 });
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
        await flushLiveTranscriptRows();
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

/** A memory store that counts the writes that change something, as the real stores do. */
function countingStore() {
    const store = memoryStore();
    let writes = 0;
    const counting: TranscriptPageCacheStore & { records: Map<string, TranscriptPageCacheRecordV1>; writes: () => number } = {
        records: store.records,
        read: store.read,
        update: async (key, update) => {
            const current = structuredClone(store.records.get(key) ?? null);
            const next = update(current);
            if (next === current) return;
            writes += 1;
            if (next) store.records.set(key, structuredClone(next));
            else store.records.delete(key);
        },
        writes: () => writes,
    };
    return counting;
}

describe('persistent transcript page cache: review fixes', () => {
    beforeEach(() => resetChangedAfterSupportForTests());
    afterEach(() => {
        discardTranscriptPageCacheWrites();
        vi.useRealTimers();
    });
    const text = (r: ApiMessage | undefined) => (r?.content as { c: string } | undefined)?.c;
    const note = (store: TranscriptPageCacheStore, r: ApiMessage) => noteLiveTranscriptRow({ store, scopeKey: 'scope', sessionId: 's1', row: r });
    const sidechainRow = (seq: number, sidechainId: string, updatedAt = at(seq)): ApiMessage => ({ ...row(seq, `sc${seq}`, updatedAt), sidechainId });

    it('keeps the device copy and the edit check when the check request fails for a network reason', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope-flaky' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        expect([...store.records.values()][0]!.lo).toBe(201);
        server.setRows(server.rows().map((r) => (r.seq === 220 ? row(220, 'edited-220', at(400)) : r)));

        const flaky = async (page: TranscriptPageRequest) => {
            if (page.requestPath.includes('changedAfter=')) throw new TypeError('Network request failed');
            return server.fetchNetwork(page);
        };
        const second = await fetchTranscriptPageWithCache({ ...common, fetchNetwork: flaky, purpose: 'initial', page: initialPage() });
        expect(second.messages[0]!.seq).toBe(300);
        // The device copy is kept, not reset to the latest page.
        expect([...store.records.values()][0]!.lo).toBe(201);

        // The unchecked rows below the tail are read from the network, so the edit shows.
        const count = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count + 1);
        expect(text(older.messages.find((r) => r.seq === 220))).toBe('edited-220');

        // The server was not marked as lacking `changedAfter`: the next open checks edits again.
        const third = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        expect(server.requests.slice(third).some((path) => path.includes('changedAfter='))).toBe(true);
        // And older pages come from the device again once a check succeeded.
        const fourth = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(fourth);
    });

    it('surfaces the error when the network is down for the whole open, and keeps the device copy', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope-offline' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        const before = structuredClone([...store.records.values()][0]!);
        const offline = async () => { throw new TypeError('Network request failed'); };
        await expect(fetchTranscriptPageWithCache({ ...common, fetchNetwork: offline, purpose: 'initial', page: initialPage() })).rejects.toThrow('Network request failed');
        expect([...store.records.values()][0]).toEqual(before);
    });

    it('writes a streamed edit once, after the stream goes quiet, with its latest version', async () => {
        vi.useFakeTimers();
        const server = fakeServer(range(1, 10));
        const store = countingStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        const writesBefore = store.writes();
        for (let tick = 1; tick <= 50; tick += 1) {
            await note(store, row(3, `live-${tick}`, at(50) + tick));
            await vi.advanceTimersByTimeAsync(100);
        }
        expect(store.writes()).toBe(writesBefore);
        await vi.advanceTimersByTimeAsync(LIVE_ROW_FLUSH_DELAY_MS);
        expect(store.writes()).toBe(writesBefore + 1);
        const record = [...store.records.values()][0]!;
        expect(text(record.rows.find((r) => r.seq === 3))).toBe('live-50');
    });

    it('writes a long stream at least every LIVE_ROW_FLUSH_MAX_DELAY_MS', async () => {
        vi.useFakeTimers();
        const server = fakeServer(range(1, 10));
        const store = countingStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        const writesBefore = store.writes();
        const step = LIVE_ROW_FLUSH_DELAY_MS / 2;
        let elapsed = 0;
        for (let tick = 1; elapsed + step < LIVE_ROW_FLUSH_MAX_DELAY_MS; tick += 1) {
            await note(store, row(3, `live-${tick}`, at(50) + tick));
            await vi.advanceTimersByTimeAsync(step);
            elapsed += step;
        }
        expect(store.writes()).toBe(writesBefore);
        await note(store, row(3, 'live-last', at(50) + 1_000));
        await vi.advanceTimersByTimeAsync(LIVE_ROW_FLUSH_MAX_DELAY_MS - elapsed);
        expect(store.writes()).toBe(writesBefore + 1);
    });

    it('does not write a live row that changes nothing', async () => {
        vi.useFakeTimers();
        const server = fakeServer(range(1, 10));
        const store = countingStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        const writesBefore = store.writes();
        await note(store, row(3));
        await note(store, row(99, 'outside the cached range', at(99)));
        await vi.advanceTimersByTimeAsync(LIVE_ROW_FLUSH_MAX_DELAY_MS);
        await flushLiveTranscriptRows();
        expect(store.writes()).toBe(writesBefore);
    });

    it('serves a page with live rows that are not written yet', async () => {
        vi.useFakeTimers();
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(150) });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(151, 150) });
        await note(store, row(100, 'live-100', at(999)));
        const count = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(151, 150) });
        expect(server.requests.length).toBe(count);
        expect(text(older.messages.find((r) => r.seq === 100))).toBe('live-100');
    });

    it('extends the cached tail with new live rows, so a catch-up page stays contiguous', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage(500) });
        for (let seq = 301; seq <= 310; seq += 1) await note(store, row(seq));
        await flushLiveTranscriptRows();
        server.setRows(range(1, 320));
        const newer: TranscriptPageRequest = {
            direction: 'newer',
            requestPath: `${base}?scope=main&limit=50&afterSeq=310`,
            scope: 'main',
            afterSeq: 310,
            limit: 50,
        };
        const page = await fetchTranscriptPageWithCache({ ...common, purpose: 'newer', page: newer });
        expect(page.messages.map((r) => r.seq)).toEqual(range(311, 320).map((r) => r.seq));
        const record = [...store.records.values()].find((r) => r.rows.length > 0)!;
        expect(record.atStart).toBe(true);
        expect(record.rows.map((r) => r.seq)).toEqual(range(1, 320).map((r) => r.seq));
    });

    it('applies live rows by stream: other streams advance coverage, moved rows leave or join', () => {
        const record = mergeTranscriptPage(null, [row(1), row(2), row(3)], { lo: 0, hi: Infinity }, 1);
        // Seq 4 is a sidechain row: the main stream has no row there. Seq 5 is main.
        const next = applyLiveTranscriptRows(record, [
            { row: row(5), member: true },
            { row: sidechainRow(4, 'x'), member: false },
        ]);
        expect(next.hi).toBe(5);
        expect(next.rows.map((r) => r.seq)).toEqual([1, 2, 3, 5]);
        // A gap is never bridged.
        expect(applyLiveTranscriptRows(next, [{ row: row(7), member: true }])).toBe(next);
        // Row 2 moved to a sidechain: it leaves the main copy.
        const moved = applyLiveTranscriptRows(next, [{ row: sidechainRow(2, 'x', at(99)), member: false }]);
        expect(moved.rows.map((r) => r.seq)).toEqual([1, 3, 5]);
        // And moving back puts it in place again.
        const back = applyLiveTranscriptRows(moved, [{ row: row(2, 'back', at(100)), member: true }]);
        expect(back.rows.map((r) => r.seq)).toEqual([1, 2, 3, 5]);
        // An older version never replaces a newer one.
        expect(applyLiveTranscriptRows(back, [{ row: row(2, 'old', at(50)), member: true }])).toBe(back);
    });

    it('writes nothing after a logout, from a page still loading or a live row still waiting', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const slow = async (page: TranscriptPageRequest) => {
            await gate;
            return server.fetchNetwork(page);
        };
        await fetchTranscriptPageWithCache({ sessionId: 's2', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        await noteLiveTranscriptRow({ store, scopeKey: 'scope', sessionId: 's2', row: row(100, 'live', at(500)) });
        const loading = fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: slow, purpose: 'initial', page: initialPage() });
        await Promise.resolve();
        store.records.clear();
        discardTranscriptPageCacheWrites();
        release();
        await loading;
        await flushLiveTranscriptRows();
        expect(store.records.size).toBe(0);
    });

    it('keeps the newer version of a row when an older page is merged after a live edit', () => {
        const record = mergeTranscriptPage(null, [row(1), row(2, 'live', at(500)), row(3)], { lo: 0, hi: Infinity }, 1);
        const merged = mergeTranscriptPage(record, [row(3), row(2), row(1)], { lo: 0, hi: Infinity }, 2);
        expect(text(merged.rows.find((r) => r.seq === 2))).toBe('live');
    });
});


/** A fake server whose rows carry a sidechain; `scope` and `sidechainId` filter as the real route does. */
function scopedServer(initialRows: ApiMessage[]) {
    let rows = initialRows.slice();
    const requests: string[] = [];
    const inScope = (r: ApiMessage, query: URLSearchParams) => {
        const scope = query.get('scope') ?? 'main';
        if (scope === 'all') return true;
        if (scope === 'main') return !r.sidechainId;
        return r.sidechainId === query.get('sidechainId');
    };
    const fetchNetwork = async (page: TranscriptPageRequest): Promise<ApiSessionMessagesResponse> => {
        requests.push(page.requestPath);
        const query = new URLSearchParams(page.requestPath.split('?')[1] ?? '');
        const limit = Number(query.get('limit') ?? 150);
        const afterSeq = query.get('afterSeq');
        const beforeSeq = query.get('beforeSeq');
        const changedAfter = query.get('changedAfter');
        const scoped = rows.filter((r) => inScope(r, query));
        if (changedAfter !== null) {
            const changed = scoped
                .filter((r) => (beforeSeq === null || r.seq < Number(beforeSeq))
                    && (afterSeq === null || r.seq > Number(afterSeq))
                    && (r.updatedAt ?? r.createdAt) > Number(changedAfter))
                .sort((a, b) => a.seq - b.seq);
            return { messages: changed.slice(0, limit), hasMore: changed.length > limit, nextBeforeSeq: null, nextAfterSeq: null, changedAfter: Number(changedAfter) };
        }
        const selected = afterSeq !== null
            ? scoped.filter((r) => r.seq > Number(afterSeq)).sort((a, b) => a.seq - b.seq)
            : scoped.filter((r) => beforeSeq === null || r.seq < Number(beforeSeq)).sort((a, b) => b.seq - a.seq);
        const hasMore = selected.length > limit;
        return { messages: selected.slice(0, limit), hasMore, nextBeforeSeq: null, nextAfterSeq: null };
    };
    return { fetchNetwork, requests, setRows: (next: ApiMessage[]) => { rows = next; }, rows: () => rows };
}

describe('persistent transcript page cache: second review round', () => {
    beforeEach(() => resetChangedAfterSupportForTests());
    afterEach(() => {
        discardTranscriptPageCacheWrites();
    });
    const inSidechain = (seq: number, sidechainId: string, updatedAt = at(seq)): ApiMessage => ({ ...row(seq, `sc${seq}`, updatedAt), sidechainId });
    const sidechainPage = (sidechainId: string, limit = 40): TranscriptPageRequest => ({
        direction: 'initial',
        requestPath: `${base}?scope=sidechain&limit=${limit}&sidechainId=${sidechainId}`,
        scope: 'sidechain',
        sidechainId,
    });
    const mainKey = 'scope|2:s1|main|';
    const sidechainKey = (id: string) => `scope|2:s1|sidechain|${id}`;

    it('treats a response without a boolean hasMore as proving no coverage', () => {
        expect(coverageOfResponse(`${base}?scope=main`, { messages: [row(1)] } as unknown as ApiSessionMessagesResponse)).toBeNull();
        expect(coverageOfResponse(`${base}?scope=main&afterSeq=3`, { messages: [], hasMore: 'no' } as unknown as ApiSessionMessagesResponse)).toBeNull();
    });

    it('checks edits in the stream\'s own scope, so edits of other streams cost nothing', async () => {
        // A sparse sidechain: every 10th row is sc1, the rest is main.
        const rows = range(1, 2000).map((r) => (r.seq % 10 === 0 ? inSidechain(r.seq, 'sc1') : r));
        const server = scopedServer(rows);
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: sidechainPage('sc1', 150) });
        const before = store.records.get(sidechainKey('sc1'))!;
        expect(before.lo).toBe(510);

        // Every main row was streamed (edited) since, and one sc1 row.
        server.setRows(server.rows().map((r) => {
            if (r.seq === 700) return inSidechain(700, 'sc1', at(5_000));
            return r.sidechainId ? r : row(r.seq, `edited-${r.seq}`, at(5_000));
        }));
        resetChangedAfterSupportForTests();
        const start = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: sidechainPage('sc1', 20) });
        const editChecks = server.requests.slice(start).filter((path) => path.includes('changedAfter='));
        expect(editChecks).toHaveLength(1);
        const query = new URLSearchParams(editChecks[0]!.split('?')[1]);
        expect(query.get('scope')).toBe('sidechain');
        expect(query.get('sidechainId')).toBe('sc1');
        const after = store.records.get(sidechainKey('sc1'))!;
        // Patched, not reset to one page.
        expect(after.lo).toBe(510);
        expect(after.rows.every((r) => r.sidechainId === 'sc1')).toBe(true);
        expect(after.rows.find((r) => r.seq === 700)?.updatedAt).toBe(at(5_000));
        expect(isTranscriptStreamEditCheckedThisRun(sidechainKey('sc1'))).toBe(true);
    });

    it('adds a row that moved into a sidechain while the app was closed', async () => {
        const rows = range(1, 100).map((r) => (r.seq % 2 === 0 ? inSidechain(r.seq, 'sc1') : r));
        const server = scopedServer(rows);
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: sidechainPage('sc1', 40) });
        const before = store.records.get(sidechainKey('sc1'))!;
        expect(before.lo).toBe(22);
        expect(before.rows.some((r) => r.id === 'id-51')).toBe(false);

        server.setRows(server.rows().map((r) => (r.seq === 51 ? inSidechain(51, 'sc1', at(300)) : r)));
        resetChangedAfterSupportForTests();
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: sidechainPage('sc1', 10) });
        const after = store.records.get(sidechainKey('sc1'))!;
        expect(after.rows.find((r) => r.id === 'id-51')?.sidechainId).toBe('sc1');
        expect(after.rows.map((r) => r.seq)).toEqual([...after.rows.map((r) => r.seq)].sort((a, b) => a - b));
    });

    it('removes a live row from another sidechain stream seen in this run when it moves', async () => {
        const rows = range(1, 60).map((r) => inSidechain(r.seq, 'sc1'));
        const server = scopedServer(rows);
        const store = memoryStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: sidechainPage('sc1', 40) });
        expect(store.records.get(sidechainKey('sc1'))!.rows.some((r) => r.id === 'id-50')).toBe(true);

        await noteLiveTranscriptRow({ store, scopeKey: 'scope', sessionId: 's1', row: inSidechain(50, 'sc2', at(500)) });
        await flushLiveTranscriptRows();
        expect(store.records.get(sidechainKey('sc1'))!.rows.some((r) => r.id === 'id-50')).toBe(false);
    });

    it('answers older pages from the device only for streams checked since the last reconnect or resume', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        let count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count);

        markTranscriptCacheEditChecksStale();
        count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count + 1);

        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count);
    });

    it('reads a stream not opened in this run from the network, as a fork parent load does', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        server.setRows(server.rows().map((r) => (r.seq === 220 ? row(220, 'edited-220', at(400)) : r)));
        // A new run: the device copy is still there, nothing has checked it yet.
        resetChangedAfterSupportForTests();
        const count = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count + 1);
        expect((older.messages.find((r) => r.seq === 220)?.content as { c: string }).c).toBe('edited-220');
    });

    it('does not count a check that a reconnect interrupted', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        markTranscriptCacheEditChecksStale();
        const reconnecting = async (page: TranscriptPageRequest) => {
            const response = await server.fetchNetwork(page);
            if (page.requestPath.includes('changedAfter=')) markTranscriptCacheEditChecksStale();
            return response;
        };
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: reconnecting, purpose: 'initial', page: initialPage() });
        const count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count + 1);
    });

    it('falls back to the network when storage hangs, and does not wait for the write', async () => {
        const server = fakeServer(range(1, 100));
        const hung: TranscriptPageCacheStore = {
            read: () => new Promise(() => undefined),
            update: () => new Promise(() => undefined),
        };
        const events: Array<{ kind: string; reason?: string }> = [];
        const startedAt = Date.now();
        const page = await fetchTranscriptPageWithCache({
            sessionId: 's1',
            store: hung,
            scopeKey: 'scope',
            fetchNetwork: server.fetchNetwork,
            purpose: 'initial',
            page: initialPage(),
            storageTimeoutMs: 20,
            onCacheEvent: (event) => events.push(event),
        });
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(page.messages[0]!.seq).toBe(100);
        // The read timed out; nothing is written on top of a copy that could not be read.
        expect(events.filter((event) => event.kind === 'error' && event.reason === 'timeout')).toHaveLength(1);
    });

    it('takes the page from the network alone when waiting live rows cannot be written', async () => {
        const server = fakeServer(range(1, 100));
        const store = memoryStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        const reads = vi.fn(store.read);
        const stuck: TranscriptPageCacheStore = { read: reads, update: () => new Promise(() => undefined) };
        await noteLiveTranscriptRow({ store: stuck, scopeKey: 'scope', sessionId: 's1', row: row(101, 'live') });
        const events: Array<{ kind: string; reason?: string }> = [];
        const count = server.requests.length;
        const page = await fetchTranscriptPageWithCache({
            sessionId: 's1',
            store: stuck,
            scopeKey: 'scope',
            fetchNetwork: server.fetchNetwork,
            purpose: 'initial',
            page: initialPage(),
            storageTimeoutMs: 20,
            onCacheEvent: (event) => events.push(event),
        });
        expect(page.messages[0]!.seq).toBe(100);
        expect(server.requests.length).toBe(count + 1);
        expect(reads).not.toHaveBeenCalled();
        expect(events).toEqual([{ kind: 'error', purpose: 'initial', reason: 'timeout' }]);
    });
});

describe('persistent transcript page cache: third review round', () => {
    beforeEach(() => resetChangedAfterSupportForTests());
    afterEach(() => {
        discardTranscriptPageCacheWrites();
    });
    const mainKey = 'scope|2:s1|main|';
    const sidechainKey = (id: string) => `scope|2:s1|sidechain|${id}`;
    const inSidechain = (seq: number, sidechainId: string, updatedAt = at(seq)): ApiMessage => ({ ...row(seq, `sc${seq}`, updatedAt), sidechainId });
    const sidechainPage = (sidechainId: string, limit = 40): TranscriptPageRequest => ({
        direction: 'initial',
        requestPath: `${base}?scope=sidechain&limit=${limit}&sidechainId=${sidechainId}`,
        scope: 'sidechain',
        sidechainId,
    });
    const text = (r: ApiMessage | undefined) => (r?.content as { c: string } | undefined)?.c;
    const queryOf = (path: string) => new URLSearchParams(path.split('?')[1] ?? '');
    /** The server's reply with `hasMore` left out, for requests `pick` selects. */
    const withoutHasMore = (
        fetchNetwork: (page: TranscriptPageRequest) => Promise<ApiSessionMessagesResponse>,
        pick: (query: URLSearchParams) => boolean,
    ) => async (page: TranscriptPageRequest): Promise<ApiSessionMessagesResponse> => {
        const response = await fetchNetwork(page);
        if (!pick(queryOf(page.requestPath))) return response;
        const { hasMore: _hasMore, ...rest } = response;
        return rest as unknown as ApiSessionMessagesResponse;
    };

    it('serves the latest page from the network and writes nothing when the stored copy cannot be read', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, store, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, store, purpose: 'older', page: olderPage(251) });
        const before = structuredClone(store.records.get(mainKey)!);
        expect(before.lo).toBe(201);
        const stuck = () => new Promise<TranscriptPageCacheRecordV1 | null>(() => undefined);
        const failing = async (): Promise<TranscriptPageCacheRecordV1 | null> => { throw new Error('read failed'); };
        for (const read of [stuck, failing]) {
            const update = vi.fn(store.update);
            const events: Array<{ kind: string; reason?: string }> = [];
            const page = await fetchTranscriptPageWithCache({
                ...common,
                store: { read, update },
                purpose: 'initial',
                page: initialPage(),
                storageTimeoutMs: 20,
                onCacheEvent: (event) => events.push(event),
            });
            expect(page.messages[0]!.seq).toBe(300);
            expect(update).not.toHaveBeenCalled();
            expect(events.map((event) => event.kind)).toEqual(['error', 'miss']);
        }
        // The accumulated history is still there.
        expect(store.records.get(mainKey)).toEqual(before);
    });

    it('vouches for nothing when the tail revalidation does not say whether more rows exist', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        markTranscriptCacheEditChecksStale();
        const changedAtBefore = store.records.get(mainKey)!.changedAt;
        server.setRows(server.rows().map((r) => (r.seq === 260 ? row(260, 'edited-260', at(900)) : r)));
        const fetchNetwork = withoutHasMore(server.fetchNetwork, (q) => q.has('afterSeq') && !q.has('changedAfter'));
        const page = await fetchTranscriptPageWithCache({ ...common, fetchNetwork, purpose: 'initial', page: initialPage() });
        expect(page.messages[0]!.seq).toBe(300);
        expect(text(page.messages.find((r) => r.seq === 260))).toBe('edited-260');
        // The edit check alone (row 260) does not raise the mark, and the stream is not vouched for.
        expect(store.records.get(mainKey)!.changedAt).toBe(changedAtBefore);
        expect(isTranscriptStreamEditCheckedThisRun(mainKey)).toBe(false);
    });

    it('does not take an edit check reply without a boolean hasMore as complete', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope' } as const;
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork: server.fetchNetwork, purpose: 'older', page: olderPage(251) });
        expect(store.records.get(mainKey)!.lo).toBe(201);
        const fetchNetwork = withoutHasMore(server.fetchNetwork, (q) => q.has('changedAfter'));
        await fetchTranscriptPageWithCache({ ...common, fetchNetwork, purpose: 'initial', page: initialPage() });
        // Treated as too many edits: the stream starts over from the latest page.
        expect(store.records.get(mainKey)!.lo).toBe(251);
    });

    it('keeps a sidechain in use among the streams live rows reach, and stops vouching for one dropped', async () => {
        const server = scopedServer(range(1, 60).map((r) => inSidechain(r.seq, 'sc0')));
        const store = memoryStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: sidechainPage('sc0') });
        expect(isTranscriptStreamEditCheckedThisRun(sidechainKey('sc0'))).toBe(true);
        const live = (seq: number, sidechainId: string) => noteLiveTranscriptRow({ store, scopeKey: 'scope', sessionId: 's1', row: inSidechain(seq, sidechainId) });
        for (let i = 1; i <= 31; i += 1) await live(100 + i, `sc${i}`);
        // sc0 is in use again: it is now the most recently used, so sc1 is the one dropped.
        await live(200, 'sc0');
        await live(300, 'sc32');
        expect(isTranscriptStreamEditCheckedThisRun(sidechainKey('sc0'))).toBe(true);
        for (let i = 33; i <= 64; i += 1) await live(300 + i, `sc${i}`);
        expect(isTranscriptStreamEditCheckedThisRun(sidechainKey('sc0'))).toBe(false);
    });

    it('stops answering older pages from the device copy when live rows could not be written', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        await fetchTranscriptPageWithCache({ sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork, purpose: 'initial', page: initialPage() });
        expect(isTranscriptStreamEditCheckedThisRun(mainKey)).toBe(true);
        const failing: TranscriptPageCacheStore = { read: store.read, update: async () => { throw new Error('disk error'); } };
        await noteLiveTranscriptRow({ store: failing, scopeKey: 'scope', sessionId: 's1', row: row(301) });
        await flushLiveTranscriptRows();
        expect(isTranscriptStreamEditCheckedThisRun(mainKey)).toBe(false);
    });

    it('after a reconnect, checks a stream with one small request on its first older page, then answers from the device', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        markTranscriptCacheEditChecksStale();
        server.setRows(server.rows().map((r) => (r.seq === 220 ? row(220, 'edited-220', at(400)) : r)));

        let count = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count + 1);
        const check = queryOf(server.requests[count]!);
        expect(check.get('changedAfter')).not.toBeNull();
        expect(check.get('limit')).toBe('50');
        expect(older.messages).toHaveLength(50);
        expect(text(older.messages.find((r) => r.seq === 220))).toBe('edited-220');
        expect(text(store.records.get(mainKey)!.rows.find((r) => r.seq === 220))).toBe('edited-220');

        count = server.requests.length;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count);
    });

    it('takes the older page from the network when the lazy check finds more edits than one page', async () => {
        const server = fakeServer(range(1, 300));
        const store = memoryStore();
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;
        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage() });
        await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        markTranscriptCacheEditChecksStale();
        server.setRows(server.rows().map((r) => (r.seq >= 201 ? row(r.seq, `edited-${r.seq}`, at(900)) : r)));

        const count = server.requests.length;
        const older = await fetchTranscriptPageWithCache({ ...common, purpose: 'older', page: olderPage(251) });
        expect(server.requests.length).toBe(count + 2);
        expect(older.messages.every((r) => text(r) === `edited-${r.seq}`)).toBe(true);
        expect(isTranscriptStreamEditCheckedThisRun(mainKey)).toBe(false);
    });
});
