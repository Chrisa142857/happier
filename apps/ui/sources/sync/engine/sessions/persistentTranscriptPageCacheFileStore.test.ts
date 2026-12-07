import { describe, expect, it } from 'vitest';

import type { ApiMessage, ApiSessionMessagesResponse } from '@/sync/api/types/apiTypes';

import {
    buildTranscriptStreamCacheKey,
    discardTranscriptPageCacheWrites,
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

/** memoryFs with the rename and listing the native adapter has; `written` logs every file written. */
function memoryFsWithRename() {
    const fs = memoryFs();
    const written: string[] = [];
    const writeText = fs.writeText;
    return Object.assign(fs, {
        written,
        writeText: async (name: string, text: string) => {
            written.push(name);
            await writeText(name, text);
        },
        rename: async (from: string, to: string) => {
            await Promise.resolve();
            if (fs.files.has(to)) throw new Error('destination exists');
            const text = fs.files.get(from);
            if (text === undefined) throw new Error('source missing');
            fs.files.delete(from);
            fs.files.set(to, text);
        },
        list: async () => [...fs.files.keys()],
    });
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
        list() {
            return [...files.keys()]
                .filter((key) => key.startsWith(`${this.uri}/`) && !key.slice(this.uri.length + 1).includes('/'))
                .map((key) => new File(this, key.slice(this.uri.length + 1)));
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
        get name() { return this.uri.slice(this.uri.lastIndexOf('/') + 1); }
        rename(newName: string) {
            const target = `${this.uri.slice(0, this.uri.lastIndexOf('/'))}/${newName}`;
            if (files.has(target)) throw new Error('destination exists');
            files.set(target, files.get(this.uri)!);
            files.delete(this.uri);
        }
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
    const Paths = { document: new Directory('file:///documents'), cache: new Directory('file:///caches') };
    directories.add('file:///documents');
    directories.add('file:///caches');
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
        expect(directories.has('file:///caches/happier-transcript-cache')).toBe(true);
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

    it('keeps the cache out of backed-up storage and deletes the old documents folder', async () => {
        const { expo, files, directories } = fakeExpo();
        directories.add('file:///documents/happier-transcript-cache');
        files.set('file:///documents/happier-transcript-cache/index.json', '{}');
        const fs = createExpoTranscriptCacheFileSystem(expo)!;
        expect(directories.has('file:///documents/happier-transcript-cache')).toBe(false);
        expect([...files.keys()].some((key) => key.startsWith('file:///documents/'))).toBe(false);
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        await store.update('a', () => mergeTranscriptPage(null, range(1, 3), { lo: 0, hi: Infinity }, 1));
        expect([...files.keys()].every((key) => key.startsWith('file:///caches/happier-transcript-cache/'))).toBe(true);
    });

    it('reads an empty cache when the OS emptied the cache folder', async () => {
        const { expo, directories } = fakeExpo();
        const fs = createExpoTranscriptCacheFileSystem(expo)!;
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        await store.update('a', () => mergeTranscriptPage(null, range(1, 3), { lo: 0, hi: Infinity }, 1));
        new (expo as { Directory: new (parent: string, name?: string) => { delete: () => void } }).Directory('file:///caches', 'happier-transcript-cache').delete();
        expect(directories.has('file:///caches/happier-transcript-cache')).toBe(false);
        expect(await store.read('a')).toBeNull();
        await store.update('b', () => mergeTranscriptPage(null, range(1, 3), { lo: 0, hi: Infinity }, 1));
        expect(await store.read('b')).not.toBeNull();
    });

    it('never writes index.json in place, and reads the index a crash left in the temp file', async () => {
        const fs = memoryFsWithRename();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10, now: () => 7 });
        await store.update('a', () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        expect(fs.written).not.toContain('index.json');
        expect(JSON.parse(fs.files.get('index.json')!)).toEqual({ [transcriptCacheFileName('a')]: [7, 'a'] });

        // A crash after index.json was removed and before the rename: only the temp file is left.
        fs.files.set('index.next.json', fs.files.get('index.json')!);
        fs.files.delete('index.json');
        const reopened = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        expect(await reopened.read('a')).not.toBeNull();
        await reopened.removeWhere!((key) => key === 'a');
        expect(fs.files.has(transcriptCacheFileName('a'))).toBe(false);
    });

    it('deletes stream files that a lost or unreadable index no longer accounts for', async () => {
        const fs = memoryFsWithRename();
        const first = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        await first.update('a', () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        await first.update('b', () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        fs.files.set('index.json', '{"t-0000');
        const next = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        expect(await next.read('a')).toBeNull();
        expect([...fs.files.keys()].filter((name) => /^t-/.test(name))).toEqual([]);
    });

    it('takes a deleted stream out of the index', async () => {
        const fs = memoryFs();
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        await store.update('a', () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        await store.update('b', () => mergeTranscriptPage(null, [row(1)], { lo: 0, hi: Infinity }, 0));
        await store.update('a', () => null);
        expect(fs.files.has(transcriptCacheFileName('a'))).toBe(false);
        expect(Object.keys(JSON.parse(fs.files.get('index.json')!))).toEqual([transcriptCacheFileName('b')]);
    });

    it('writes no index entry for a stream once a logout happened while the index was busy', async () => {
        const memory = memoryFs();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const fs = Object.assign(memory, {
            writeText: async (name: string, text: string) => {
                if (name === 'index.json') await gate;
                await Promise.resolve();
                memory.files.set(name, text);
            },
        });
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        const keyA = buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 'a', scope: 'main' });
        const keyB = buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 'b', scope: 'main' });
        const record = mergeTranscriptPage(null, range(1, 3), { lo: 0, hi: Infinity }, 1);
        const writingA = store.update(keyA, () => record);
        const writingB = store.update(keyB, () => record);
        // Both stream files are written; A's index write is held, B's waits behind it.
        for (let i = 0; i < 50 && !fs.files.has(transcriptCacheFileName(keyB)); i += 1) await Promise.resolve();
        expect(fs.files.has(transcriptCacheFileName(keyB))).toBe(true);
        for (let i = 0; i < 20; i += 1) await Promise.resolve();

        discardTranscriptPageCacheWrites();
        fs.files.clear();
        release();
        await Promise.all([writingA, writingB]);
        const index = JSON.parse(fs.files.get('index.json') ?? '{}') as Record<string, unknown>;
        expect(Object.keys(index)).not.toContain(transcriptCacheFileName(keyB));
    });

    it('writes no index back when a logout happens while an index change is reading the index', async () => {
        const memory = memoryFs();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let held = false;
        const fs = Object.assign(memory, {
            rename: async (from: string, to: string) => {
                await Promise.resolve();
                memory.files.set(to, memory.files.get(from)!);
                memory.files.delete(from);
            },
            readText: async (name: string) => {
                if (name === 'index.json' && !held) {
                    held = true;
                    await gate;
                }
                await Promise.resolve();
                return memory.files.get(name) ?? null;
            },
        });
        const store = createFileTranscriptPageCacheStore({ fs, maxStreams: 10 });
        const key = buildTranscriptStreamCacheKey({ scopeKey: 'scope', sessionId: 'a', scope: 'main' });
        const writing = store.update(key, () => mergeTranscriptPage(null, range(1, 3), { lo: 0, hi: Infinity }, 1));
        for (let i = 0; i < 50 && !held; i += 1) await Promise.resolve();
        expect(held).toBe(true);

        discardTranscriptPageCacheWrites();
        fs.files.clear();
        release();
        await writing;
        expect([...fs.files.keys()]).toEqual([]);
    });
});
