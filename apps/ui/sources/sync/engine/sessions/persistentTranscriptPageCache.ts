/**
 * Device-local cache of `/v1/sessions/:id/messages` rows, so reopening a session does not
 * download its whole latest page again.
 *
 * What is stored: the server's `ApiMessage` rows exactly as they arrived. For an E2EE session
 * `content` is still ciphertext here, the same bytes the server holds; nothing is decrypted
 * before it is written. A plain (non-E2EE) session's rows are stored as the server sent them.
 * On web the cache lives in the same IndexedDB store as other browser records; on iOS and
 * Android it is one file per stream in the app's documents directory. Logout
 * (`clearPersistence`) wipes both.
 *
 * Coverage model, per stream (server/account scope + session + scope + sidechain):
 * `rows` holds every server row of that stream whose seq lies in `[lo, hi]`, ascending by seq.
 * `atStart` means no row of the stream exists below `lo`. Seq is per session, so seqs inside one
 * stream need not be dense; coverage is an interval, not a count.
 *
 * Reads that can be answered from coverage are answered locally:
 *  - the initial (latest) page: revalidate only the last few cached rows plus anything newer
 *    (`afterSeq`), then build the latest page from the cache;
 *  - an older page (`beforeSeq`): served from the cache when the cache holds it.
 * Every network page that is eligible is merged back in.
 *
 * Limits: a row edited in place while no client of this device was open, and older than the
 * revalidated tail, stays at its cached version until it scrolls out of the cache. Rows updated
 * by live socket events while the app is open are patched in place (see `noteLiveTranscriptRow`).
 */
import type { ApiMessage, ApiSessionMessagesResponse } from '@/sync/api/types/apiTypes';

export type TranscriptPageCacheRecordV1 = {
    v: 1;
    rows: ApiMessage[];
    lo: number;
    hi: number;
    atStart: boolean;
    touchedAt: number;
};

export type TranscriptPageCacheStore = Readonly<{
    read: (key: string) => Promise<TranscriptPageCacheRecordV1 | null>;
    update: (
        key: string,
        update: (current: TranscriptPageCacheRecordV1 | null) => TranscriptPageCacheRecordV1 | null,
    ) => Promise<void>;
}>;

export type TranscriptPageRequest = Readonly<{
    direction: 'initial' | 'older' | 'newer';
    requestPath: string;
    scope: 'main' | 'sidechain' | 'all';
    sidechainId?: string | null;
    limit?: number;
    beforeSeq?: number;
    afterSeq?: number;
}>;

export type TranscriptPagePurpose = 'initial' | 'older' | 'newer' | 'target-window';

/** Server default page size when `limit` is omitted. */
const SERVER_DEFAULT_LIMIT = 150;
/** How many of the newest cached rows are re-fetched on every session open. */
export const REVALIDATE_TAIL_ROWS = 24;
const REVALIDATE_PAGE_LIMIT = 150;
const REVALIDATE_MAX_PAGES = 2;
export const MAX_ROWS_PER_STREAM = 1500;
/** Rough cap on one stream's stored JSON, in characters. */
const MAX_STREAM_JSON_CHARS = 8_000_000;

type Coverage = Readonly<{ lo: number; hi: number }>;

function minSeq(rows: readonly ApiMessage[]): number {
    let out = Infinity;
    for (const row of rows) if (row.seq < out) out = row.seq;
    return out;
}

function maxSeq(rows: readonly ApiMessage[]): number {
    let out = -Infinity;
    for (const row of rows) if (row.seq > out) out = row.seq;
    return out;
}

function readQuery(requestPath: string): URLSearchParams | null {
    const index = requestPath.indexOf('?');
    if (index < 0) return new URLSearchParams();
    try {
        return new URLSearchParams(requestPath.slice(index + 1));
    } catch {
        return null;
    }
}

/** Only unfiltered row pages describe a whole stream; role filters and projections do not. */
export function isTranscriptPageCacheEligible(requestPath: string): boolean {
    const query = readQuery(requestPath);
    if (!query) return false;
    if (query.has('role') || query.has('roles') || query.has('projection')) return false;
    if (query.has('beforeSeq') && query.has('afterSeq')) return false;
    return true;
}

function readFiniteInteger(query: URLSearchParams, name: string): number | null {
    const raw = query.get(name);
    if (raw === null) return null;
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : null;
}

function resolveLimit(page: TranscriptPageRequest): number {
    if (typeof page.limit === 'number' && Number.isFinite(page.limit) && page.limit >= 1) {
        return Math.min(500, Math.trunc(page.limit));
    }
    const query = readQuery(page.requestPath);
    const fromQuery = query ? readFiniteInteger(query, 'limit') : null;
    return fromQuery !== null && fromQuery >= 1 ? Math.min(500, fromQuery) : SERVER_DEFAULT_LIMIT;
}

/** The seq interval a server response proves complete, from the request that produced it. */
export function coverageOfResponse(requestPath: string, response: ApiSessionMessagesResponse): Coverage | null {
    const query = readQuery(requestPath);
    if (!query) return null;
    const afterSeq = readFiniteInteger(query, 'afterSeq');
    const beforeSeq = readFiniteInteger(query, 'beforeSeq');
    const hasMore = response.hasMore === true && response.messages.length > 0;
    if (afterSeq !== null) {
        return { lo: afterSeq + 1, hi: hasMore ? maxSeq(response.messages) : Infinity };
    }
    return {
        lo: hasMore ? minSeq(response.messages) : 0,
        hi: beforeSeq !== null ? beforeSeq - 1 : Infinity,
    };
}

function byId(rows: readonly ApiMessage[]): Map<string, ApiMessage> {
    const map = new Map<string, ApiMessage>();
    for (const row of rows) map.set(row.id, row);
    return map;
}

function sortAscending(rows: ApiMessage[]): ApiMessage[] {
    return rows.sort((left, right) => left.seq - right.seq);
}

function enforceCaps(record: TranscriptPageCacheRecordV1): TranscriptPageCacheRecordV1 {
    let rows = record.rows;
    let lo = record.lo;
    let atStart = record.atStart;
    if (rows.length > MAX_ROWS_PER_STREAM) {
        rows = rows.slice(rows.length - MAX_ROWS_PER_STREAM);
        lo = rows[0]!.seq;
        atStart = false;
    }
    while (rows.length > 1 && JSON.stringify(rows).length > MAX_STREAM_JSON_CHARS) {
        rows = rows.slice(Math.ceil(rows.length / 2));
        lo = rows[0]!.seq;
        atStart = false;
    }
    return { ...record, rows, lo, atStart };
}

/** Merge one server page into a stream record. Pure; safe to re-run inside a storage transaction. */
export function mergeTranscriptPage(
    current: TranscriptPageCacheRecordV1 | null,
    fetched: readonly ApiMessage[],
    coverage: Coverage,
    now: number,
): TranscriptPageCacheRecordV1 {
    const fetchedMax = fetched.length > 0 ? maxSeq(fetched) : -Infinity;
    const effectiveHi = coverage.hi === Infinity ? Math.max(fetchedMax, coverage.lo - 1) : coverage.hi;
    const contiguous = current !== null
        && coverage.lo <= current.hi + 1
        && effectiveHi >= current.lo - 1;

    if (!contiguous) {
        return enforceCaps({
            v: 1,
            rows: sortAscending([...byId(fetched).values()]),
            lo: coverage.lo,
            hi: effectiveHi,
            atStart: coverage.lo <= 0,
            touchedAt: now,
        });
    }

    const kept = current.rows.filter((row) => row.seq < coverage.lo || row.seq > coverage.hi);
    const merged = byId(kept);
    for (const row of fetched) merged.set(row.id, row);
    return enforceCaps({
        v: 1,
        rows: sortAscending([...merged.values()]),
        lo: Math.min(current.lo, coverage.lo),
        hi: coverage.hi === Infinity ? effectiveHi : Math.max(current.hi, effectiveHi),
        atStart: current.atStart || coverage.lo <= 0,
        touchedAt: now,
    });
}

/**
 * A descending page of at most `limit` rows with seq below `beforeSeq`, as the server would send
 * it, or null when the cache cannot prove the page complete.
 */
export function readDescendingPageFromCache(
    record: TranscriptPageCacheRecordV1,
    beforeSeq: number,
    limit: number,
): ApiSessionMessagesResponse | null {
    if (beforeSeq !== Infinity && (beforeSeq < record.lo || beforeSeq > record.hi + 1)) return null;
    const below = beforeSeq === Infinity ? record.rows : record.rows.filter((row) => row.seq < beforeSeq);
    if (below.length < limit && !record.atStart) return null;
    const messages = below.slice(Math.max(0, below.length - limit)).reverse();
    const hasMore = below.length > limit || (!record.atStart && messages.length > 0);
    return {
        messages,
        hasMore,
        nextBeforeSeq: hasMore ? messages[messages.length - 1]!.seq : null,
        nextAfterSeq: null,
    };
}

function withQuery(requestPath: string, edit: (query: URLSearchParams) => void): string {
    const index = requestPath.indexOf('?');
    const base = index < 0 ? requestPath : requestPath.slice(0, index);
    const query = readQuery(requestPath) ?? new URLSearchParams();
    edit(query);
    return `${base}?${query.toString()}`;
}

export function buildTranscriptStreamCacheKey(params: Readonly<{
    scopeKey: string;
    sessionId: string;
    scope: 'main' | 'sidechain' | 'all';
    sidechainId?: string | null;
}>): string {
    const sidechain = params.scope === 'sidechain' ? (params.sidechainId ?? '') : '';
    return `${params.scopeKey}|${params.sessionId.length}:${params.sessionId}|${params.scope}|${sidechain}`;
}

export type FetchTranscriptPageWithCacheParams = Readonly<{
    sessionId: string;
    purpose: TranscriptPagePurpose;
    page: TranscriptPageRequest;
    /** Null disables the cache (no signed-in scope, no storage on this platform). */
    store: TranscriptPageCacheStore | null;
    scopeKey: string | null;
    fetchNetwork: (page: TranscriptPageRequest) => Promise<ApiSessionMessagesResponse>;
    now?: () => number;
    onCacheEvent?: (event: TranscriptPageCacheEvent) => void;
}>;

export type TranscriptPageCacheEvent = Readonly<{
    kind: 'served' | 'revalidated' | 'miss' | 'stored' | 'error';
    purpose: TranscriptPagePurpose;
    rowsFromCache?: number;
    rowsFromNetwork?: number;
}>;

async function safeRead(
    store: TranscriptPageCacheStore,
    key: string,
    onCacheEvent: FetchTranscriptPageWithCacheParams['onCacheEvent'],
    purpose: TranscriptPagePurpose,
): Promise<TranscriptPageCacheRecordV1 | null> {
    try {
        const record = await store.read(key);
        return record && record.v === 1 && Array.isArray(record.rows) ? record : null;
    } catch {
        onCacheEvent?.({ kind: 'error', purpose });
        return null;
    }
}

async function safeMerge(
    store: TranscriptPageCacheStore,
    key: string,
    pages: ReadonlyArray<Readonly<{ rows: readonly ApiMessage[]; coverage: Coverage }>>,
    now: number,
    onCacheEvent: FetchTranscriptPageWithCacheParams['onCacheEvent'],
    purpose: TranscriptPagePurpose,
    reset = false,
): Promise<void> {
    if (pages.length === 0) return;
    try {
        await store.update(key, (current) => {
            let record = reset ? null : current;
            for (const page of pages) record = mergeTranscriptPage(record, page.rows, page.coverage, now);
            return record;
        });
        onCacheEvent?.({ kind: 'stored', purpose });
    } catch {
        onCacheEvent?.({ kind: 'error', purpose });
    }
}

/**
 * Fetch one messages page, answering it from the local cache where the cache proves it complete.
 * The network is always used for `newer` and `target-window` pages and for any filtered page.
 * A cache failure never fails the fetch: it falls back to the network.
 */
export async function fetchTranscriptPageWithCache(
    params: FetchTranscriptPageWithCacheParams,
): Promise<ApiSessionMessagesResponse> {
    const { page, purpose, store, scopeKey, fetchNetwork, onCacheEvent } = params;
    const now = params.now ?? Date.now;
    if (!store || !scopeKey || !isTranscriptPageCacheEligible(page.requestPath)) {
        return fetchNetwork(page);
    }
    const key = buildTranscriptStreamCacheKey({
        scopeKey,
        sessionId: params.sessionId,
        scope: page.scope,
        sidechainId: page.sidechainId,
    });
    const limit = resolveLimit(page);

    const fetchAndStore = async (): Promise<ApiSessionMessagesResponse> => {
        const response = await fetchNetwork(page);
        const coverage = coverageOfResponse(page.requestPath, response);
        if (coverage) {
            await safeMerge(store, key, [{ rows: response.messages, coverage }], now(), onCacheEvent, purpose);
        }
        return response;
    };

    if (purpose === 'older' && page.direction === 'older') {
        const query = readQuery(page.requestPath);
        const beforeSeq = query ? readFiniteInteger(query, 'beforeSeq') : null;
        if (beforeSeq !== null) {
            const record = await safeRead(store, key, onCacheEvent, purpose);
            const cached = record ? readDescendingPageFromCache(record, beforeSeq, limit) : null;
            if (cached) {
                onCacheEvent?.({ kind: 'served', purpose, rowsFromCache: cached.messages.length, rowsFromNetwork: 0 });
                return cached;
            }
        }
        onCacheEvent?.({ kind: 'miss', purpose });
        return fetchAndStore();
    }

    const query = readQuery(page.requestPath);
    const isLatestPage = purpose === 'initial'
        && page.direction === 'initial'
        && query !== null
        && !query.has('beforeSeq')
        && !query.has('afterSeq');
    if (!isLatestPage) return fetchAndStore();

    const record = await safeRead(store, key, onCacheEvent, purpose);
    if (!record || record.rows.length === 0) {
        onCacheEvent?.({ kind: 'miss', purpose });
        return fetchAndStore();
    }

    // Revalidate the newest cached rows and fetch anything after them.
    const anchorIndex = Math.max(0, record.rows.length - REVALIDATE_TAIL_ROWS);
    let afterSeq = record.rows[anchorIndex]!.seq - 1;
    let working: TranscriptPageCacheRecordV1 = record;
    const fetchedPages: Array<{ rows: readonly ApiMessage[]; coverage: Coverage }> = [];
    let networkRows = 0;
    let exhausted = false;
    for (let pageIndex = 0; pageIndex < REVALIDATE_MAX_PAGES; pageIndex += 1) {
        const revalidatePath = withQuery(page.requestPath, (q) => {
            q.delete('beforeSeq');
            q.set('afterSeq', String(afterSeq));
            q.set('limit', String(REVALIDATE_PAGE_LIMIT));
        });
        const response = await fetchNetwork({
            ...page,
            direction: 'newer',
            requestPath: revalidatePath,
            limit: REVALIDATE_PAGE_LIMIT,
            beforeSeq: undefined,
            afterSeq,
        });
        const coverage = coverageOfResponse(revalidatePath, response);
        if (!coverage) break;
        networkRows += response.messages.length;
        fetchedPages.push({ rows: response.messages, coverage });
        working = mergeTranscriptPage(working, response.messages, coverage, now());
        if (coverage.hi === Infinity) {
            exhausted = true;
            break;
        }
        afterSeq = coverage.hi;
    }

    if (!exhausted) {
        // Too much is new: one latest page is cheaper than catching up row by row.
        onCacheEvent?.({ kind: 'miss', purpose });
        const response = await fetchNetwork(page);
        const coverage = coverageOfResponse(page.requestPath, response);
        if (coverage) {
            await safeMerge(store, key, [{ rows: response.messages, coverage }], now(), onCacheEvent, purpose);
        }
        return response;
    }

    await safeMerge(store, key, fetchedPages, now(), onCacheEvent, purpose);
    const served = readDescendingPageFromCache(working, Infinity, limit);
    if (!served) {
        onCacheEvent?.({ kind: 'miss', purpose });
        return fetchAndStore();
    }
    onCacheEvent?.({
        kind: 'revalidated',
        purpose,
        rowsFromCache: Math.max(0, served.messages.length - networkRows),
        rowsFromNetwork: networkRows,
    });
    return served;
}

/**
 * Patch a row that a live socket event delivered. Only rows the cache already holds are
 * replaced; coverage is never extended from a socket event, because a socket event cannot prove
 * that no other row was missed.
 */
export async function noteLiveTranscriptRow(params: Readonly<{
    store: TranscriptPageCacheStore | null;
    scopeKey: string | null;
    sessionId: string;
    row: ApiMessage;
}>): Promise<void> {
    const { store, scopeKey, sessionId, row } = params;
    if (!store || !scopeKey) return;
    const sidechainId = typeof row.sidechainId === 'string' && row.sidechainId.length > 0 ? row.sidechainId : null;
    const keys = [
        buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'all' }),
        sidechainId
            ? buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'sidechain', sidechainId })
            : buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'main' }),
    ];
    for (const key of keys) {
        try {
            await store.update(key, (current) => {
                if (!current) return current;
                const index = current.rows.findIndex((cached) => cached.id === row.id);
                if (index < 0) return current;
                const previous = current.rows[index]!;
                const previousUpdatedAt = previous.updatedAt ?? previous.createdAt;
                const nextUpdatedAt = row.updatedAt ?? row.createdAt;
                if (nextUpdatedAt < previousUpdatedAt) return current;
                const rows = current.rows.slice();
                rows[index] = row;
                return { ...current, rows };
            });
        } catch {
            // Best effort: the next session open revalidates the tail anyway.
        }
    }
}
