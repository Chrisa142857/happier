/**
 * Device-local cache of `/v1/sessions/:id/messages` rows, so reopening a session does not
 * download its whole latest page again.
 *
 * What is stored: the server's `ApiMessage` rows exactly as they arrived. For an E2EE session
 * `content` is still ciphertext here, the same bytes the server holds; nothing is decrypted
 * before it is written. A plain (non-E2EE) session's rows are stored as the server sent them.
 * On web the cache lives in the same IndexedDB store as other browser records; on iOS and
 * Android it is one file per stream in the app's cache directory. Logout
 * (`clearPersistence`) wipes both, and drops writes still in flight
 * (`discardTranscriptPageCacheWrites`).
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
 * Edits: rows are edited in place on the server (streamed replies, delivery state). On every
 * reopen the tail is refetched, and rows below the tail edited since `changedAt` are fetched with
 * `changedAfter` (servers that do not echo it get no cache). While the app is open, live socket
 * rows patch cached rows and extend a contiguous tail (see `noteLiveTranscriptRow`); they are
 * collected in memory and written a little later, one write per stream. Rows a server deletes by
 * retention stay in the device copy until they leave the cache.
 */
import type { ApiMessage, ApiSessionMessagesResponse } from '@/sync/api/types/apiTypes';

export type TranscriptPageCacheRecordV1 = {
    v: 1;
    rows: ApiMessage[];
    lo: number;
    hi: number;
    atStart: boolean;
    touchedAt: number;
    /**
     * Every server edit made before this time (epoch ms, server clock) is reflected in `rows`.
     * Missing on records that cannot vouch for that; such records are refetched on reopen.
     */
    changedAt?: number;
};

export type TranscriptPageCacheStore = Readonly<{
    read: (key: string) => Promise<TranscriptPageCacheRecordV1 | null>;
    update: (
        key: string,
        update: (current: TranscriptPageCacheRecordV1 | null) => TranscriptPageCacheRecordV1 | null,
    ) => Promise<void>;
    /** Delete every stream whose key matches. */
    removeWhere?: (matches: (key: string) => boolean) => Promise<void>;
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
/** Edits are looked up from a little before the recorded time, for writes that commit late. */
export const CHANGED_AFTER_MARGIN_MS = 5 * 60_000;
/** Edited rows below the tail are read in pages of this size, up to CHANGED_MAX_PAGES pages; */
const CHANGED_PAGE_LIMIT = 200;
/** with more edits than that the stream is refetched instead of patched. */
const CHANGED_MAX_PAGES = 3;
/** Scope keys whose server ignored `changedAfter`; the reopen shortcut is skipped for them. */
const scopesWithoutChangedAfter = new Set<string>();
/**
 * Streams whose stored rows were checked against the server in this run, since the socket last
 * reconnected and the app last came to the foreground. Older pages are answered from the device
 * copy only for these streams: any other stream may hold rows edited while nothing was listening
 * (app closed or in the background, socket down, a fork parent never opened in this run).
 */
const streamsEditCheckedThisRun = new Set<string>();
/** Bumped by `markTranscriptCacheEditChecksStale`; a check that started before it counts for nothing. */
let editCheckEpoch = 0;
/** Sidechain ids seen in this run, per session (`sessionStreamPrefix`), for rows that change stream. */
const seenSidechainsBySession = new Map<string, Set<string>>();
const MAX_SEEN_SIDECHAINS_PER_SESSION = 32;
/** Bumped on logout; work that started before it writes nothing to the device copy. */
let cacheGeneration = 0;
/**
 * How long one cache storage step may take before the fetch stops waiting for it (a hung
 * IndexedDB transaction, a blocked file write). Reads then fall back to the network; writes keep
 * running in the background and the page is returned without them.
 */
export const TRANSCRIPT_CACHE_STORAGE_TIMEOUT_MS = 1_500;

export function resetChangedAfterSupportForTests(): void {
    scopesWithoutChangedAfter.clear();
    streamsEditCheckedThisRun.clear();
    seenSidechainsBySession.clear();
}

/**
 * Socket reconnect, app back in the foreground: live rows may have been missed, so no stream
 * counts as edit-checked any more. Each one is checked again on its next reopen; until then its
 * older pages come from the network.
 */
export function markTranscriptCacheEditChecksStale(): void {
    editCheckEpoch += 1;
    streamsEditCheckedThisRun.clear();
}

/** True when the stream's stored rows were checked against the server in this run. */
export function isTranscriptStreamEditCheckedThisRun(key: string): boolean {
    return streamsEditCheckedThisRun.has(key);
}

const TIMED_OUT: unique symbol = Symbol('transcript cache storage timed out');

/** `work`, or TIMED_OUT when it takes longer than `timeoutMs`. A late rejection is swallowed. */
function raceStorage<T>(work: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
    work.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    });
    return Promise.race([work, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

/** The HTTP status a page fetch failed with, when the fetch reports one (`httpStatus`). */
function readHttpStatus(error: unknown): number | null {
    if (!error || typeof error !== 'object') return null;
    const status = (error as { httpStatus?: unknown }).httpStatus;
    return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

export function currentTranscriptPageCacheGeneration(): number {
    return cacheGeneration;
}

/**
 * Logout: every cache write that is pending or still running is dropped, so it cannot bring the
 * cleared device copy back. Call before the storage itself is cleared.
 */
export function discardTranscriptPageCacheWrites(): void {
    cacheGeneration += 1;
    for (const streams of pendingLiveStreams.values()) {
        for (const pending of streams.values()) {
            if (pending.timer) clearTimeout(pending.timer);
        }
    }
    pendingLiveStreams.clear();
    // Writes still running belong to the cleared generation and change nothing when they land;
    // nothing new waits behind them (one that never finishes would hold every later flush).
    liveFlushesInFlight.clear();
    streamsEditCheckedThisRun.clear();
    seenSidechainsBySession.clear();
}

/** A view of `store` whose writes become no-ops once the cache was cleared after `generation`. */
function writesUntilCleared(store: TranscriptPageCacheStore, generation: number): TranscriptPageCacheStore {
    return {
        ...store,
        update: (key, update) => store.update(key, (current) => (cacheGeneration === generation ? update(current) : current)),
    };
}

function rowUpdatedAt(row: ApiMessage): number {
    return typeof row.updatedAt === 'number' ? row.updatedAt : row.createdAt;
}

function maxUpdatedAt(rows: readonly ApiMessage[]): number | undefined {
    let out: number | undefined;
    for (const row of rows) {
        const at = rowUpdatedAt(row);
        if (Number.isFinite(at) && (out === undefined || at > out)) out = at;
    }
    return out;
}

/** A stored record that is well formed enough to answer reads from; anything else is ignored. */
export function isUsableTranscriptPageCacheRecord(value: unknown): value is TranscriptPageCacheRecordV1 {
    if (!value || typeof value !== 'object') return false;
    const record = value as Partial<TranscriptPageCacheRecordV1>;
    if (record.v !== 1 || !Array.isArray(record.rows)) return false;
    if (typeof record.lo !== 'number' || !Number.isFinite(record.lo)) return false;
    if (typeof record.hi !== 'number' || !Number.isFinite(record.hi)) return false;
    if (typeof record.atStart !== 'boolean') return false;
    if (record.changedAt !== undefined && (typeof record.changedAt !== 'number' || !Number.isFinite(record.changedAt))) return false;
    let previousSeq = -Infinity;
    for (const row of record.rows as unknown[]) {
        if (!row || typeof row !== 'object') return false;
        const candidate = row as Partial<ApiMessage>;
        if (typeof candidate.id !== 'string' || typeof candidate.seq !== 'number' || !Number.isFinite(candidate.seq)) return false;
        if (typeof candidate.createdAt !== 'number' || !candidate.content || typeof candidate.content !== 'object') return false;
        if (candidate.seq <= previousSeq || candidate.seq < record.lo || candidate.seq > record.hi) return false;
        previousSeq = candidate.seq;
    }
    return true;
}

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
    // A response that does not say whether more rows exist proves nothing about coverage.
    if (typeof response.hasMore !== 'boolean') return null;
    const hasMore = response.hasMore && response.messages.length > 0;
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

    if (!contiguous && current !== null && effectiveHi < current.lo - 1) {
        // An older page with a gap below the kept rows: keep the newest rows, which every reopen
        // needs, and leave this page uncached.
        return current;
    }
    if (!contiguous) {
        return enforceCaps({
            v: 1,
            rows: sortAscending([...byId(fetched).values()]),
            lo: coverage.lo,
            hi: effectiveHi,
            atStart: coverage.lo <= 0,
            touchedAt: now,
            // Rows fetched just now carry every edit made before the newest of them.
            ...(fetched.length > 0 ? { changedAt: maxUpdatedAt(fetched) } : {}),
        });
    }

    const kept = current.rows.filter((row) => row.seq < coverage.lo || row.seq > coverage.hi);
    const merged = byId(kept);
    const held = byId(current.rows);
    for (const row of fetched) {
        // A page fetched before a live edit and merged after it must not bring the old version back.
        const previous = held.get(row.id);
        const keepPrevious = previous !== undefined && previous.seq === row.seq && rowUpdatedAt(previous) > rowUpdatedAt(row);
        merged.set(row.id, keepPrevious ? previous : row);
    }
    return enforceCaps({
        v: 1,
        rows: sortAscending([...merged.values()]),
        lo: Math.min(current.lo, coverage.lo),
        hi: coverage.hi === Infinity ? effectiveHi : Math.max(current.hi, effectiveHi),
        atStart: current.atStart || coverage.lo <= 0,
        touchedAt: now,
        // A page merged into older rows cannot vouch for edits to those rows; keep the old mark.
        ...(current.changedAt !== undefined ? { changedAt: current.changedAt } : {}),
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

/** The part of a stream key shared by every stream of one session under one scope key. */
function sessionStreamPrefix(scopeKey: string, sessionId: string): string {
    return `${scopeKey}|${sessionId.length}:${sessionId}|`;
}

function normalizedSidechainId(row: ApiMessage): string | null {
    return typeof row.sidechainId === 'string' && row.sidechainId.length > 0 ? row.sidechainId : null;
}

function noteSeenSidechain(scopeKey: string, sessionId: string, sidechainId: string | null | undefined): void {
    if (typeof sidechainId !== 'string' || sidechainId.length === 0) return;
    const prefix = sessionStreamPrefix(scopeKey, sessionId);
    let seen = seenSidechainsBySession.get(prefix);
    if (!seen) {
        seen = new Set();
        seenSidechainsBySession.set(prefix, seen);
    }
    // Least recently used first: a stream in use moves to the end.
    if (seen.delete(sidechainId)) {
        seen.add(sidechainId);
        return;
    }
    if (seen.size >= MAX_SEEN_SIDECHAINS_PER_SESSION) {
        const dropped = seen.values().next().value!;
        seen.delete(dropped);
        // Live rows no longer reach the dropped stream, so a row that leaves it would stay in its
        // device copy: its older pages come from the network until its next edit check.
        streamsEditCheckedThisRun.delete(buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'sidechain', sidechainId: dropped }));
    }
    seen.add(sidechainId);
}

/** Whether `row` belongs to the stream `scope` / `sidechainId` names. */
function rowBelongsToStream(row: ApiMessage, scope: TranscriptPageRequest['scope'], sidechainId: string | null | undefined): boolean {
    if (scope === 'all') return true;
    const rowSidechain = normalizedSidechainId(row);
    if (scope === 'main') return rowSidechain === null;
    return rowSidechain !== null && rowSidechain === (sidechainId ?? '');
}

/** True for every stream key of `sessionId`, under any server/account scope. */
export function isTranscriptStreamKeyForSession(key: string, sessionId: string): boolean {
    return key.includes(`|${sessionId.length}:${sessionId}|`);
}

/** Drop everything this device keeps for a deleted session. Never throws. */
export async function forgetSessionTranscriptRows(store: TranscriptPageCacheStore | null, sessionId: string): Promise<void> {
    if (!store?.removeWhere) return;
    try {
        await store.removeWhere((key) => isTranscriptStreamKeyForSession(key, sessionId));
    } catch {
        // Best effort.
    }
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
    /** Defaults to TRANSCRIPT_CACHE_STORAGE_TIMEOUT_MS. */
    storageTimeoutMs?: number;
}>;

export type TranscriptPageCacheEvent = Readonly<{
    kind: 'served' | 'revalidated' | 'miss' | 'stored' | 'error';
    purpose: TranscriptPagePurpose;
    /** Set on an `error` when a storage step took longer than the storage timeout. */
    reason?: 'timeout';
    rowsFromCache?: number;
    rowsFromNetwork?: number;
}>;

type StorageContext = Readonly<{
    onCacheEvent: FetchTranscriptPageWithCacheParams['onCacheEvent'];
    purpose: TranscriptPagePurpose;
    timeoutMs: number;
}>;

/** A storage read that failed or took too long: the device copy may still be there. */
const STORAGE_UNAVAILABLE: unique symbol = Symbol('transcript cache storage unavailable');

/**
 * The stored record; null when there is none or it is unusable; STORAGE_UNAVAILABLE when the
 * read failed or took too long. Only null may lead to replacing the stored stream: an
 * unavailable read says nothing about what the device holds (on a phone the read may be waiting
 * behind a write of the same file).
 */
async function safeRead(
    store: TranscriptPageCacheStore,
    key: string,
    context: StorageContext,
): Promise<TranscriptPageCacheRecordV1 | null | typeof STORAGE_UNAVAILABLE> {
    try {
        const record = await raceStorage(store.read(key), context.timeoutMs);
        if (record === TIMED_OUT) {
            context.onCacheEvent?.({ kind: 'error', purpose: context.purpose, reason: 'timeout' });
            return STORAGE_UNAVAILABLE;
        }
        return isUsableTranscriptPageCacheRecord(record) ? record : null;
    } catch {
        context.onCacheEvent?.({ kind: 'error', purpose: context.purpose });
        return STORAGE_UNAVAILABLE;
    }
}

/** Run one write; true once it is stored. A write that takes too long keeps running unawaited. */
async function safeWrite(work: () => Promise<void>, context: StorageContext): Promise<boolean> {
    try {
        const outcome = await raceStorage(work(), context.timeoutMs);
        if (outcome === TIMED_OUT) {
            context.onCacheEvent?.({ kind: 'error', purpose: context.purpose, reason: 'timeout' });
            return false;
        }
        context.onCacheEvent?.({ kind: 'stored', purpose: context.purpose });
        return true;
    } catch {
        context.onCacheEvent?.({ kind: 'error', purpose: context.purpose });
        return false;
    }
}

async function safeMerge(
    store: TranscriptPageCacheStore,
    key: string,
    pages: ReadonlyArray<Readonly<{ rows: readonly ApiMessage[]; coverage: Coverage }>>,
    now: number,
    context: StorageContext,
    reset = false,
): Promise<boolean> {
    if (pages.length === 0) return false;
    return safeWrite(() => store.update(key, (current) => {
        let record = reset || !isUsableTranscriptPageCacheRecord(current) ? null : current;
        for (const page of pages) record = mergeTranscriptPage(record, page.rows, page.coverage, now);
        return record;
    }), context);
}

async function safeUpdate(
    store: TranscriptPageCacheStore,
    key: string,
    update: (current: TranscriptPageCacheRecordV1 | null) => TranscriptPageCacheRecordV1 | null,
    context: StorageContext,
): Promise<boolean> {
    return safeWrite(() => store.update(key, (current) => update(isUsableTranscriptPageCacheRecord(current) ? current : null)), context);
}

type EditCheckResult =
    | Readonly<{ kind: 'complete'; rows: ApiMessage[] }>
    /** More edits than the budget, or a reply that does not say whether more exist. */
    | Readonly<{ kind: 'incomplete' }>
    /** The server cannot filter by `changedAfter`; the scope key is remembered. */
    | Readonly<{ kind: 'unsupported' }>
    /** Offline, timeout, 5xx: says nothing about the server. */
    | Readonly<{ kind: 'failed' }>;

/**
 * Rows of this stream with `lo <= seq < beforeSeq` edited since `changedAt` (less the margin),
 * oldest seq first, in pages of `pageLimit`, at most `maxPages` pages.
 *
 * The check asks for the stream's own scope. The server never moves a row to another stream
 * (an update that names another sidechain is refused), so the stream's own edited rows are all
 * the device copy can lack. A row that joined the stream comes back as edited too and is added
 * by `applyEditedRows`. Asking for every stream (scope=all) would also download the edited rows
 * of every other stream in the range, which for a sparse sidechain is most of the session.
 */
async function fetchEditedRows(params: Readonly<{
    page: TranscriptPageRequest;
    fetchNetwork: FetchTranscriptPageWithCacheParams['fetchNetwork'];
    scopeKey: string;
    lo: number;
    beforeSeq: number;
    changedAt: number;
    maxPages: number;
    pageLimit: number;
}>): Promise<EditCheckResult> {
    const { page, fetchNetwork, scopeKey, beforeSeq, pageLimit } = params;
    const changedAfter = Math.max(0, Math.trunc(params.changedAt - CHANGED_AFTER_MARGIN_MS));
    const rows: ApiMessage[] = [];
    let afterSeq: number | undefined = params.lo >= 1 ? params.lo - 1 : undefined;
    for (let pageIndex = 0; pageIndex < params.maxPages; pageIndex += 1) {
        const fromSeq = afterSeq;
        const changedPath = withQuery(page.requestPath, (q) => {
            if (fromSeq !== undefined) q.set('afterSeq', String(fromSeq));
            else q.delete('afterSeq');
            q.set('beforeSeq', String(beforeSeq));
            q.set('changedAfter', String(changedAfter));
            q.set('limit', String(pageLimit));
        });
        let changed: ApiSessionMessagesResponse;
        try {
            changed = await fetchNetwork({
                ...page,
                direction: 'older',
                requestPath: changedPath,
                limit: pageLimit,
                beforeSeq,
                afterSeq: fromSeq,
            });
        } catch (error) {
            if (readHttpStatus(error) === 400) {
                // A server without `changedAfter` rejects `afterSeq` with `beforeSeq`.
                scopesWithoutChangedAfter.add(scopeKey);
                return { kind: 'unsupported' };
            }
            return { kind: 'failed' };
        }
        if (typeof changed.changedAfter !== 'number') {
            // The server ignored the filter: it cannot report edits, so do not answer from rows.
            scopesWithoutChangedAfter.add(scopeKey);
            return { kind: 'unsupported' };
        }
        if (!Array.isArray(changed.messages) || typeof changed.hasMore !== 'boolean') return { kind: 'incomplete' };
        rows.push(...changed.messages);
        if (!changed.hasMore || changed.messages.length === 0) return { kind: 'complete', rows };
        afterSeq = maxSeq(changed.messages);
    }
    return { kind: 'incomplete' };
}

/**
 * Fetch one messages page, answering it from the local cache where the cache proves it complete.
 * The network is always used for `newer` and `target-window` pages and for any filtered page.
 * A cache failure never fails the fetch: it falls back to the network.
 */
export async function fetchTranscriptPageWithCache(
    params: FetchTranscriptPageWithCacheParams,
): Promise<ApiSessionMessagesResponse> {
    const { page, purpose, scopeKey, fetchNetwork, onCacheEvent } = params;
    const now = params.now ?? Date.now;
    if (!params.store || !scopeKey || !isTranscriptPageCacheEligible(page.requestPath)) {
        return fetchNetwork(page);
    }
    const context: StorageContext = {
        onCacheEvent,
        purpose,
        timeoutMs: params.storageTimeoutMs ?? TRANSCRIPT_CACHE_STORAGE_TIMEOUT_MS,
    };
    const store = writesUntilCleared(params.store, cacheGeneration);
    const key = buildTranscriptStreamCacheKey({
        scopeKey,
        sessionId: params.sessionId,
        scope: page.scope,
        sidechainId: page.sidechainId,
    });
    if (page.scope === 'sidechain') noteSeenSidechain(scopeKey, params.sessionId, page.sidechainId);
    const limit = resolveLimit(page);
    // Live rows not yet written are part of what the device holds. If storage does not answer,
    // the device copy cannot be trusted for this page: take it from the network alone.
    const flushed = await raceStorage(flushLiveRowsOfStream(params.store, key), context.timeoutMs);
    if (flushed === TIMED_OUT) {
        onCacheEvent?.({ kind: 'error', purpose, reason: 'timeout' });
        return fetchNetwork(page);
    }
    const epochAtStart = editCheckEpoch;
    const generationAtStart = cacheGeneration;
    /** Every row now stored for this stream was read from the server in this run. */
    const markEditChecked = () => {
        if (editCheckEpoch === epochAtStart && cacheGeneration === generationAtStart) streamsEditCheckedThisRun.add(key);
    };

    const fetchAndStore = async (): Promise<ApiSessionMessagesResponse> => {
        const response = await fetchNetwork(page);
        const coverage = coverageOfResponse(page.requestPath, response);
        if (coverage) {
            await safeMerge(store, key, [{ rows: response.messages, coverage }], now(), context);
        }
        return response;
    };

    /** A fresh latest page replaces whatever the device held for this stream. */
    const fetchLatestAndReset = async (): Promise<ApiSessionMessagesResponse> => {
        const response = await fetchNetwork(page);
        const coverage = coverageOfResponse(page.requestPath, response);
        if (coverage && await safeMerge(store, key, [{ rows: response.messages, coverage }], now(), context, true)) {
            markEditChecked();
        }
        return response;
    };

    const belongs = (row: ApiMessage) => rowBelongsToStream(row, page.scope, page.sidechainId);

    /**
     * An older page of a stream not checked since the last reconnect or resume: check every
     * stored row for edits, with one request of at most one page of rows (never more rows than
     * the page it may replace), then answer from the patched device copy. Null when the check
     * cannot settle it; the caller then takes the page from the network.
     */
    const checkStreamThenServeOlder = async (
        record: TranscriptPageCacheRecordV1,
        recordChangedAt: number,
        beforeSeq: number,
    ): Promise<ApiSessionMessagesResponse | null> => {
        const check = await fetchEditedRows({
            page,
            fetchNetwork,
            scopeKey,
            lo: record.lo,
            beforeSeq: record.hi + 1,
            changedAt: recordChangedAt,
            maxPages: 1,
            pageLimit: limit,
        });
        if (check.kind !== 'complete') {
            if (check.kind === 'failed') streamsEditCheckedThisRun.delete(key);
            return null;
        }
        const patched = applyEditedRows(record, check.rows, belongs);
        const served = readDescendingPageFromCache(patched, beforeSeq, limit);
        if (!served) return null;
        // The edit mark is left as it is: the next reopen checks from it again, which costs a
        // few rows and needs no reasoning about rows another window wrote meanwhile.
        if (check.rows.length === 0 || await safeUpdate(store, key, (current) => (current ? applyEditedRows(current, check.rows, belongs) : current), context)) {
            markEditChecked();
        }
        const rowsFromNetwork = check.rows.filter(belongs).length;
        onCacheEvent?.({
            kind: 'revalidated',
            purpose,
            rowsFromCache: Math.max(0, served.messages.length - rowsFromNetwork),
            rowsFromNetwork,
        });
        return served;
    };

    if (purpose === 'older' && page.direction === 'older') {
        const query = readQuery(page.requestPath);
        const beforeSeq = query ? readFiniteInteger(query, 'beforeSeq') : null;
        const checked = streamsEditCheckedThisRun.has(key);
        if (beforeSeq !== null && (checked || !scopesWithoutChangedAfter.has(scopeKey))) {
            const record = await safeRead(store, key, context);
            const usable = record && record !== STORAGE_UNAVAILABLE ? record : null;
            const cached = usable ? readDescendingPageFromCache(usable, beforeSeq, limit) : null;
            if (cached && checked) {
                onCacheEvent?.({ kind: 'served', purpose, rowsFromCache: cached.messages.length, rowsFromNetwork: 0 });
                return cached;
            }
            if (cached && usable && usable.changedAt !== undefined) {
                const checkedPage = await checkStreamThenServeOlder(usable, usable.changedAt, beforeSeq);
                if (checkedPage) return checkedPage;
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

    const record = await safeRead(store, key, context);
    if (record === STORAGE_UNAVAILABLE) {
        // The device copy may hold a long history that this read could not reach in time. Serve
        // the page from the network and write nothing: a reset here would replace that history
        // with one page.
        onCacheEvent?.({ kind: 'miss', purpose });
        return fetchNetwork(page);
    }
    if (!record || record.rows.length === 0 || record.changedAt === undefined || scopesWithoutChangedAfter.has(scopeKey)) {
        onCacheEvent?.({ kind: 'miss', purpose });
        return fetchLatestAndReset();
    }

    const recordChangedAt = record.changedAt;
    const anchorIndex = Math.max(0, record.rows.length - REVALIDATE_TAIL_ROWS);
    const anchorSeq = record.rows[anchorIndex]!.seq;
    const observed: ApiMessage[] = [];
    let working: TranscriptPageCacheRecordV1 = record;
    let networkRows = 0;

    // 1. Rows below the tail that were edited since this device last looked.
    const edited: ApiMessage[] = [];
    if (anchorIndex > 0) {
        const check = await fetchEditedRows({
            page,
            fetchNetwork,
            scopeKey,
            lo: record.lo,
            beforeSeq: anchorSeq,
            changedAt: recordChangedAt,
            maxPages: CHANGED_MAX_PAGES,
            pageLimit: CHANGED_PAGE_LIMIT,
        });
        if (check.kind !== 'complete') {
            onCacheEvent?.({ kind: 'miss', purpose });
            if (check.kind === 'failed') {
                // Offline, timeout, auth refresh, 5xx: this says nothing about the server. Keep the
                // device copy, take a plain latest page (whose failure surfaces as it would without
                // the cache), and read older pages from the network until a check succeeds.
                streamsEditCheckedThisRun.delete(key);
                return fetchAndStore();
            }
            // A server without `changedAfter`, or too many edits to patch (or a reply that does
            // not say whether more exist): start over from the latest page.
            return fetchLatestAndReset();
        }
        edited.push(...check.rows);
        networkRows += check.rows.filter(belongs).length;
        observed.push(...check.rows);
        working = applyEditedRows(working, edited, belongs);
    }

    // 2. Revalidate the newest cached rows and fetch anything after them.
    let afterSeq = anchorSeq - 1;
    const fetchedPages: Array<{ rows: readonly ApiMessage[]; coverage: Coverage }> = [];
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
        if (!coverage) {
            // The reply does not prove which rows it covers: the tail is not revalidated, so
            // nothing is vouched for. Take one plain page and do not raise the edit mark.
            onCacheEvent?.({ kind: 'miss', purpose });
            return fetchAndStore();
        }
        networkRows += response.messages.length;
        observed.push(...response.messages);
        fetchedPages.push({ rows: response.messages, coverage });
        working = mergeTranscriptPage(working, response.messages, coverage, now());
        if (coverage.hi === Infinity) {
            exhausted = true;
            break;
        }
        afterSeq = coverage.hi;
    }

    // Every row the cache holds is now current up to the newest edit seen in these responses.
    const observedAt = maxUpdatedAt(observed);
    const changedAt = observedAt === undefined ? recordChangedAt : Math.max(recordChangedAt, observedAt);
    const saveObserved = () => safeUpdate(store, key, (current) => {
        let next = current;
        if (!next) return next;
        next = applyEditedRows(next, edited, belongs);
        // Another tab or window may have changed the record since it was read. The edit check
        // only vouches for the rows this flow read, so raise the mark only if it is that record.
        const sameBase = next.changedAt === recordChangedAt && next.lo >= record.lo;
        for (const fetchedPage of fetchedPages) next = mergeTranscriptPage(next, fetchedPage.rows, fetchedPage.coverage, now());
        return sameBase ? { ...next, changedAt } : next;
    }, context);

    // Every row below the tail was checked for edits and every tail row was refetched; once that
    // is stored, older pages may come from the device copy.
    if (await saveObserved()) markEditChecked();
    else streamsEditCheckedThisRun.delete(key);

    if (!exhausted) {
        // Too much is new: keep what was fetched, then take one latest page.
        onCacheEvent?.({ kind: 'miss', purpose });
        return fetchAndStore();
    }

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
 * Apply rows the edit check returned (any stream of the session) to a stream record. A held row
 * is replaced by a newer version, or removed when it now belongs to another stream; a row of
 * this stream that the record lacks but whose seq it covers is inserted (it moved into this
 * stream). Other rows are ignored. Returns `record` itself when nothing changes.
 */
function applyEditedRows(
    record: TranscriptPageCacheRecordV1,
    edited: readonly ApiMessage[],
    belongs: (row: ApiMessage) => boolean,
): TranscriptPageCacheRecordV1 {
    if (edited.length === 0) return record;
    const heldIndex = new Map<string, number>();
    record.rows.forEach((row, index) => heldIndex.set(row.id, index));
    let rows: ApiMessage[] | null = null;
    const removed = new Set<string>();
    const added: ApiMessage[] = [];
    for (const next of edited) {
        const index = heldIndex.get(next.id);
        if (index === undefined) {
            if (belongs(next) && next.seq >= record.lo && next.seq <= record.hi) added.push(next);
            continue;
        }
        const previous = record.rows[index]!;
        if (next.seq !== previous.seq || rowUpdatedAt(next) < rowUpdatedAt(previous)) continue;
        if (!belongs(next)) {
            removed.add(next.id);
            continue;
        }
        if (!rows) rows = record.rows.slice();
        rows[index] = next;
    }
    if (!rows && removed.size === 0 && added.length === 0) return record;
    let out = rows ?? record.rows;
    if (removed.size > 0) out = out.filter((row) => !removed.has(row.id));
    if (added.length > 0) out = sortAscending([...out, ...added]);
    return { ...record, rows: out };
}

/** A live row waits this long after the last one for its stream before it is written, */
export const LIVE_ROW_FLUSH_DELAY_MS = 2_000;
/** and never longer than this after the first one, so a long streamed reply still gets written. */
export const LIVE_ROW_FLUSH_MAX_DELAY_MS = 10_000;

type LiveRow = Readonly<{ row: ApiMessage; member: boolean }>;
type PendingLiveStream = {
    readonly key: string;
    readonly generation: number;
    readonly firstAt: number;
    /** The latest version of each row, by id. */
    readonly rows: Map<string, LiveRow>;
    timer: ReturnType<typeof setTimeout> | null;
};
const pendingLiveStreams = new Map<TranscriptPageCacheStore, Map<string, PendingLiveStream>>();
const liveFlushesInFlight = new Map<TranscriptPageCacheStore, Map<string, Promise<void>>>();

function sameRowVersion(left: ApiMessage, right: ApiMessage): boolean {
    return rowUpdatedAt(left) === rowUpdatedAt(right)
        && (left.sidechainId ?? null) === (right.sidechainId ?? null)
        && JSON.stringify(left.content) === JSON.stringify(right.content);
}

/**
 * Apply live rows to a stream record. `member` says whether the row belongs to this stream (its
 * sidechain matches). Returns `record` itself when nothing changes.
 *
 * - a held row is replaced by a newer version, or removed when it moved to another stream;
 * - a row at seq `hi + 1` extends coverage by one seq (seq is unique per session, so a row of
 *   another stream at that seq proves this stream has none there), and is appended if it belongs;
 * - a member row inside `[lo, hi]` that the record lacks is inserted (it moved into this stream).
 * Coverage never grows past a seq that a live row did not prove.
 */
export function applyLiveTranscriptRows(
    record: TranscriptPageCacheRecordV1,
    liveRows: readonly LiveRow[],
): TranscriptPageCacheRecordV1 {
    let rows: ApiMessage[] | null = null;
    let hi = record.hi;
    const ordered = [...liveRows].sort((left, right) => left.row.seq - right.row.seq);
    for (const { row, member } of ordered) {
        const current: ApiMessage[] = rows ?? record.rows;
        const index = current.findIndex((cached) => cached.id === row.id);
        if (index >= 0) {
            const previous = current[index]!;
            if (previous.seq !== row.seq || rowUpdatedAt(row) < rowUpdatedAt(previous)) continue;
            if (!member) {
                rows = current.slice();
                rows.splice(index, 1);
                continue;
            }
            if (sameRowVersion(previous, row)) continue;
            rows = current.slice();
            rows[index] = row;
            continue;
        }
        if (row.seq === hi + 1) {
            hi = row.seq;
            if (member) rows = [...current, row];
            continue;
        }
        if (member && row.seq >= record.lo && row.seq <= hi) {
            rows = sortAscending([...current, row]);
        }
    }
    if (rows === null && hi === record.hi) return record;
    return enforceCaps({ ...record, rows: rows ?? record.rows, hi });
}

function flushPendingLiveStream(store: TranscriptPageCacheStore, pending: PendingLiveStream): Promise<void> {
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    const streams = pendingLiveStreams.get(store);
    if (streams?.get(pending.key) === pending) streams.delete(pending.key);
    if (streams?.size === 0) pendingLiveStreams.delete(store);
    const liveRows = [...pending.rows.values()];
    const previousFlush = liveFlushesInFlight.get(store)?.get(pending.key) ?? Promise.resolve();
    const flush = previousFlush.then(() => store.update(pending.key, (current) => {
        if (cacheGeneration !== pending.generation) return current;
        if (!isUsableTranscriptPageCacheRecord(current)) return current;
        return applyLiveTranscriptRows(current, liveRows);
    })).catch(() => {
        // Best effort: the next session open revalidates the tail anyway. Until then the device
        // copy lacks these rows, so its older pages are not answered from it.
        streamsEditCheckedThisRun.delete(pending.key);
    });
    let flushes = liveFlushesInFlight.get(store);
    if (!flushes) {
        flushes = new Map();
        liveFlushesInFlight.set(store, flushes);
    }
    flushes.set(pending.key, flush);
    void flush.finally(() => {
        if (flushes!.get(pending.key) === flush) flushes!.delete(pending.key);
        if (flushes!.size === 0 && liveFlushesInFlight.get(store) === flushes) liveFlushesInFlight.delete(store);
    });
    return flush;
}

/** Write the live rows waiting for one stream now, and wait for writes already running. */
async function flushLiveRowsOfStream(store: TranscriptPageCacheStore, key: string): Promise<void> {
    const pending = pendingLiveStreams.get(store)?.get(key);
    if (pending) await flushPendingLiveStream(store, pending);
    else await liveFlushesInFlight.get(store)?.get(key);
}

/** Write every live row still waiting (app going to the background, tests). Never throws. */
export async function flushLiveTranscriptRows(): Promise<void> {
    const flushes: Promise<void>[] = [];
    for (const [store, streams] of [...pendingLiveStreams.entries()]) {
        for (const pending of [...streams.values()]) flushes.push(flushPendingLiveStream(store, pending));
    }
    for (const streams of liveFlushesInFlight.values()) flushes.push(...streams.values());
    await Promise.all(flushes);
}

function queueLiveRow(store: TranscriptPageCacheStore, key: string, liveRow: LiveRow): void {
    const now = Date.now();
    let streams = pendingLiveStreams.get(store);
    if (!streams) {
        streams = new Map();
        pendingLiveStreams.set(store, streams);
    }
    let pending = streams.get(key);
    if (!pending) {
        pending = { key, generation: cacheGeneration, firstAt: now, rows: new Map(), timer: null };
        streams.set(key, pending);
    }
    const queued = pending.rows.get(liveRow.row.id);
    if (!queued || rowUpdatedAt(liveRow.row) >= rowUpdatedAt(queued.row)) pending.rows.set(liveRow.row.id, liveRow);
    if (pending.timer) clearTimeout(pending.timer);
    const delay = Math.max(0, Math.min(LIVE_ROW_FLUSH_DELAY_MS, pending.firstAt + LIVE_ROW_FLUSH_MAX_DELAY_MS - now));
    const target = pending;
    pending.timer = setTimeout(() => {
        void flushPendingLiveStream(store, target);
    }, delay);
}

/**
 * Note a row that a live socket event delivered (new or edited). Rows are collected per stream
 * and written after LIVE_ROW_FLUSH_DELAY_MS of quiet (at most LIVE_ROW_FLUSH_MAX_DELAY_MS after
 * the first), only the latest version of each row; a stream that would not change is not
 * written. See `applyLiveTranscriptRows` for what a live row may change.
 */
export async function noteLiveTranscriptRow(params: Readonly<{
    store: TranscriptPageCacheStore | null;
    scopeKey: string | null;
    sessionId: string;
    row: ApiMessage;
}>): Promise<void> {
    const { store, scopeKey, sessionId, row } = params;
    if (!store || !scopeKey) return;
    const sidechainId = normalizedSidechainId(row);
    queueLiveRow(store, buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'all' }), { row, member: true });
    queueLiveRow(store, buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'main' }), { row, member: sidechainId === null });
    if (sidechainId) {
        noteSeenSidechain(scopeKey, sessionId, sidechainId);
        queueLiveRow(store, buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'sidechain', sidechainId }), { row, member: true });
    }
    // A row can move between sidechains: every other sidechain stream seen in this run learns it
    // is not theirs (a held copy is removed). Streams not seen in this run are caught by the edit
    // check on their next open.
    for (const other of seenSidechainsBySession.get(sessionStreamPrefix(scopeKey, sessionId)) ?? []) {
        if (other === sidechainId) continue;
        queueLiveRow(store, buildTranscriptStreamCacheKey({ scopeKey, sessionId, scope: 'sidechain', sidechainId: other }), { row, member: false });
    }
}
