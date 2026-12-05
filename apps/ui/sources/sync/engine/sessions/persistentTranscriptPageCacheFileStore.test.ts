import { describe, expect, it } from 'vitest';

import type { ApiMessage, ApiSessionMessagesResponse } from '@/sync/api/types/apiTypes';

import {
    buildTranscriptStreamCacheKey,
    fetchTranscriptPageWithCache,
    forgetSessionTranscriptRows,
    mergeTranscriptPage,
    type TranscriptPageRequest,
} from './persistentTranscriptPageCache';
import {
    createFileTranscriptPageCacheStore,
    transcriptCacheFileName,
    type TranscriptCacheFileSystem,
} from './persistentTranscriptPageCacheFileStore';
import { createExpoTranscriptCacheFileSystem } from './persistentTranscriptPageCacheNativeFiles';

function row(seq: number, text = `m${seq}`): ApiMessage {
    return {
        id: `id-${seq}`,
        seq,
        localId: null,
        sidechainId: null,
        content: { t: 'encrypted', c: text } as ApiMessage['content'],
        createdAt: seq,
        updatedAt: seq,
    };
}

function range(from: number, to: number): ApiMessage[] {
    const out: ApiMessage[] = [];
    for (let seq = from; seq <= to; seq += 1) out.push(row(seq));
    return out;
}

function memoryFs(): TranscriptCacheFileSystem & { files: Map<string, string>; writes: number } {
    const files = new Map<string, string>();
    const fs = {
        files,
        writes: 0,
        readText: async (name: string) => {
            await Promise.resolve();
            return files.get(name) ?? null;
        },
        writeText: async (name: string, text: string) => {
            await Promise.resolve();
            fs.writes += 1;
            files.set(name, text);
        },
        remove: async (name: string) => {
            await Promise.resolve();
            files.delete(name);
        },
    };
    return fs;
}

/**
 * Minimal stand-in for expo-file-system's `File`, `Directory` and `Paths`, enough to run the
 * native adapter: paths are strings, contents live in a map.
 */
function fakeExpo() {
    const files = new Map<string, string>();
    const directories = new Set<string>();
    class Directory {
        readonly uri: string;
        constructor(parent: Directory | string, name?: string) {
            const base = typeof parent === 'string' ? parent : parent.uri;
            this.uri = name ? `${base}/${name}` : base;
        }
        get exists() { return directories.has(this.uri); }
        create() { directories.add(this.uri); }
        delete() {
            directories.delete(this.uri);
            for (const key of [...files.keys()]) if (key.startsWith(`${this.uri}/`)) files.delete(key);
        }
    }
    class File {
        readonly uri: string;
        constructor(parent: Directory, name: string) {
            if (!directories.has(parent.uri) && !files.has(`${parent.uri}/${name}`)) {
                // Mirrors the real API: constructing is fine, writing needs the directory.
            }
            this.uri = `${parent.uri}/${name}`;
        }
        get exists() { return files.has(this.uri); }
        create() {
            const dir = this.uri.slice(0, this.uri.lastIndexOf('/'));
            if (!directories.has(dir)) throw new Error('directory missing');
            files.set(this.uri, '');
        }
        write(text: string) {
            if (!files.has(this.uri)) throw new Error('file missing');
            files.set(this.uri, text);
        }
        async text() { return files.get(this.uri) ?? ''; }
        delete() { files.delete(this.uri); }
    }
    const Paths = { document: new Directory('file:///documents') };
    directories.add('file:///documents');
    return { files, directories, expo: { Directory, File, Paths } as never };
}

const base = '/v1/sessions/s1/messages';
const initialPage: TranscriptPageRequest = { direction: 'initial', requestPath: `${base}?scope=main&limit=50`, scope: 'main' };

function fakeServer(rows: ApiMessage[]) {
    const requests: string[] = [];
    return {
        requests,
        fetchNetwork: async (page: TranscriptPageRequest): Promise<ApiSessionMessagesResponse> => {
            requests.push(page.requestPath);
            const query = new URLSearchParams(page.requestPath.split('?')[1] ?? '');
            const limit = Number(query.get('limit') ?? 150);
            const afterSeq = query.get('afterSeq');
            const changedAfter = query.get('changedAfter');
            if (changedAfter !== null) {
                const beforeSeq = Number(query.get('beforeSeq') ?? Infinity);
                const changed = rows.filter((r) => r.seq < beforeSeq && r.seq > Number(afterSeq ?? -1) && (r.updatedAt ?? 0) > Number(changedAfter));
                return { messages: changed.slice(0, limit), hasMore: changed.length > limit, nextBeforeSeq: null, nextAfterSeq: null, changedAfter: Number(changedAfter) };
            }
            const selected = afterSeq !== null
                ? rows.filter((r) => r.seq > Number(afterSeq)).sort((a, b) => a.seq - b.seq)
                : rows.slice().sort((a, b) => b.seq - a.seq);
            const hasMore = selected.length > limit;
            const messages = selected.slice(0, limit);
            const last = messages[messages.length - 1];
            return {
                messages,
                hasMore,
                nextBeforeSeq: afterSeq === null && hasMore && last ? last.seq : null,
                nextAfterSeq: afterSeq !== null && hasMore && last ? last.seq : null,
            };
        },
    };
}

describe('file-backed transcript cache store (native)', () => {
    it('round-trips a record and rejects a file written for another key', async () => {
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        const record = mergeTranscriptPage(null, range(1, 5), { lo: 0, hi: Infinity }, 1);
        await store.update('a', () => record);
        expect(await store.read('a')).toEqual(record);
        // Simulate a hash collision: the stored key must match.
        fs.files.set(transcriptCacheFileName('b'), fs.files.get(transcriptCacheFileName('a'))!);
        expect(await store.read('b')).toBeNull();
    });

    it('treats a truncated file as empty', async () => {
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        fs.files.set(transcriptCacheFileName('a'), '{"key":"a","record":{"v":1,"ro');
        expect(await store.read('a')).toBeNull();
    });

    it('serializes concurrent updates to one stream', async () => {
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        await Promise.all([1, 2, 3, 4, 5].map((seq) => store.update('a', (current) => (
            mergeTranscriptPage(current, [row(seq)], { lo: seq, hi: seq }, seq)
        ))));
        expect((await store.read('a'))?.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    });

    it('drops the least recently used streams past the limit', async () => {
        let clock = 0;
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 2, now: () => ++clock });
        for (const key of ['a', 'b', 'c']) {
            await store.update(key, () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        }
        expect(await store.read('a')).toBeNull();
        expect(await store.read('b')).not.toBeNull();
        expect(await store.read('c')).not.toBeNull();
    });

    it('skips the write when nothing changed', async () => {
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        await store.update('a', (current) => current);
        expect(fs.writes).toBe(0);
    });

    it('runs the reopen flow end to end on the expo file adapter', async () => {
        const { expo, files, directories } = fakeExpo();
        const fs = createExpoTranscriptCacheFileSystem(expo);
        expect(fs).not.toBeNull();
        const store = createFileTranscriptPageCacheStore({ fs: fs!, maxStreams: 10 });
        const server = fakeServer(range(1, 300));
        const common = { sessionId: 's1', store, scopeKey: 'scope', fetchNetwork: server.fetchNetwork } as const;

        await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage });
        expect(directories.has('file:///documents/happier-transcript-cache')).toBe(true);
        expect([...files.keys()].some((key) => key.endsWith('/index.json'))).toBe(true);
        const stored = [...files.entries()].find(([key]) => !key.endsWith('/index.json'))![1];
        // Content is written as the server sent it (ciphertext for E2EE sessions).
        expect(stored).toContain('"t":"encrypted"');

        const second = await fetchTranscriptPageWithCache({ ...common, purpose: 'initial', page: initialPage });
        expect(server.requests[1]).toContain('changedAfter=');
        expect(server.requests[2]).toContain('afterSeq=276');
        expect(second.messages).toHaveLength(50);
        expect(second.messages[0]?.seq).toBe(300);
    });

    it('removes every stream of a deleted session and keeps the others', async () => {
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        const keyA = buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 's1', scope: 'main' });
        const keyB = buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 's1', scope: 'sidechain', sidechainId: 'x' });
        const keyC = buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 's11', scope: 'main' });
        for (const key of [keyA, keyB, keyC]) {
            await store.update(key, () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        }
        await forgetSessionTranscriptRows(store, 's1');
        expect(await store.read(keyA)).toBeNull();
        expect(await store.read(keyB)).toBeNull();
        expect(await store.read(keyC)).not.toBeNull();
        expect(fs.files.size).toBe(2);
    });

    it('reads an index written by the first version of this store', async () => {
        const fs = memoryFs();
        fs.files.set('index.json', JSON.stringify({ [transcriptCacheFileName('old')]: 5 }));
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 1, now: () => 10 });
        await store.update('new', () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        expect(JSON.parse(fs.files.get('index.json')!)).toEqual({ [transcriptCacheFileName('new')]: [10, 'new'] });
    });
});
