import Fastify, { type FastifyInstance } from 'fastify';
import { brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { enableApiCompression } from './enableApiCompression';
import { enableApiEtag, matchesIfNoneMatch } from './enableApiEtag';

const big = { sessions: Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, metadata: 'x'.repeat(200) })) };

async function withApp(run: (app: FastifyInstance, state: { value: unknown }) => Promise<void>, env: NodeJS.ProcessEnv = {}) {
    const app = Fastify();
    const state = { value: big as unknown };
    try {
        await enableApiCompression(app);
        enableApiEtag(app, env);
        app.get('/v2/sessions', () => state.value);
        app.get('/v1/no-store', (_req, reply) => { reply.header('cache-control', 'no-store'); return big; });
        app.post('/v2/sessions', () => big);
        app.get('/v1/missing', (_req, reply) => { reply.code(404); return { error: 'nope' }; });
        app.get('/not-api', () => big);
        app.get('/v1/blob', (_req, reply) => { reply.type('application/octet-stream'); return Buffer.alloc(4096, 7); });
        await run(app, state);
    } finally {
        await app.close();
    }
}

describe('API conditional GET', () => {
    it('answers an unchanged body with an empty 304 and a changed body with 200', async () => {
        await withApp(async (app, state) => {
            const first = await app.inject({ url: '/v2/sessions', headers: { authorization: 'Bearer a' } });
            expect(first.statusCode).toBe(200);
            const etag = String(first.headers.etag);
            expect(etag).toMatch(/^W\/".+"$/);
            expect(first.headers['cache-control']).toBe('private, no-cache');
            expect(String(first.headers.vary).toLowerCase()).toContain('authorization');

            const second = await app.inject({ url: '/v2/sessions', headers: { authorization: 'Bearer a', 'if-none-match': etag } });
            expect(second.statusCode).toBe(304);
            expect(second.rawPayload.length).toBe(0);

            state.value = { ...big, hasNext: true };
            const third = await app.inject({ url: '/v2/sessions', headers: { authorization: 'Bearer a', 'if-none-match': etag } });
            expect(third.statusCode).toBe(200);
            expect(third.json()).toEqual(state.value);
            expect(third.headers.etag).not.toBe(etag);
        });
    });

    it('shares one weak tag across encodings and still compresses the 200', async () => {
        await withApp(async (app) => {
            const plain = await app.inject({ url: '/v2/sessions' });
            const br = await app.inject({ url: '/v2/sessions', headers: { 'accept-encoding': 'br' } });
            expect(br.headers['content-encoding']).toBe('br');
            expect(brotliDecompressSync(br.rawPayload).toString()).toBe(JSON.stringify(big));
            expect(br.headers.etag).toBe(plain.headers.etag);
            const revalidated = await app.inject({ url: '/v2/sessions', headers: { 'accept-encoding': 'br', 'if-none-match': String(plain.headers.etag) } });
            expect(revalidated.statusCode).toBe(304);
            expect(revalidated.rawPayload.length).toBe(0);
        });
    });

    it('sends a 304 with no body headers and the same Vary as the 200', async () => {
        await withApp(async (app) => {
            const first = await app.inject({ url: '/v2/sessions', headers: { authorization: 'Bearer a', 'accept-encoding': 'br' } });
            const second = await app.inject({
                url: '/v2/sessions',
                headers: { authorization: 'Bearer a', 'accept-encoding': 'br', 'if-none-match': String(first.headers.etag) },
            });
            expect(second.statusCode).toBe(304);
            expect(second.headers['content-length']).toBeUndefined();
            expect(second.headers['content-type']).toBeUndefined();
            const varyOf = (value: unknown) => String(value).toLowerCase().split(',').map((v) => v.trim()).sort();
            expect(varyOf(second.headers.vary)).toEqual(varyOf(first.headers.vary));
        });
    });

    it('gives the 304 the Vary of its 200 whatever the Accept-Encoding', async () => {
        await withApp(async (app) => {
            for (const encoding of [undefined, 'identity', 'gzip;q=0', 'deflate', 'gzip, br']) {
                const headers: Record<string, string> = { authorization: 'Bearer a' };
                if (encoding) headers['accept-encoding'] = encoding;
                const first = await app.inject({ url: '/v2/sessions', headers });
                const second = await app.inject({ url: '/v2/sessions', headers: { ...headers, 'if-none-match': String(first.headers.etag) } });
                expect(second.statusCode).toBe(304);
                const varyOf = (value: unknown) => String(value ?? '').toLowerCase().split(',').map((v) => v.trim()).sort();
                expect(varyOf(second.headers.vary)).toEqual(varyOf(first.headers.vary));
            }
        });
    });

    it('gives a 304 the Vary of its 200 for a binary body too', async () => {
        await withApp(async (app) => {
            const headers = { authorization: 'Bearer a', 'accept-encoding': 'gzip' };
            const first = await app.inject({ url: '/v1/blob', headers });
            const second = await app.inject({ url: '/v1/blob', headers: { ...headers, 'if-none-match': String(first.headers.etag) } });
            expect(second.statusCode).toBe(304);
            const varyOf = (value: unknown) => String(value ?? '').toLowerCase().split(',').map((v) => v.trim()).sort();
            expect(varyOf(second.headers.vary)).toEqual(varyOf(first.headers.vary));
            expect(varyOf(first.headers.vary)).toContain('accept-encoding');
        });
    });

    it('leaves no-store, non-GET, error and non-API responses alone', async () => {
        await withApp(async (app) => {
            for (const [method, url] of [['GET', '/v1/no-store'], ['POST', '/v2/sessions'], ['GET', '/v1/missing'], ['GET', '/not-api']] as const) {
                const response = await app.inject({ method, url, headers: { 'if-none-match': '*' } });
                expect(response.statusCode).not.toBe(304);
                expect(response.headers.etag).toBeUndefined();
            }
        });
    });

    it('is off when egress savings are off', async () => {
        await withApp(async (app) => {
            const response = await app.inject({ url: '/v2/sessions' });
            expect(response.headers.etag).toBeUndefined();
        }, { HAPPIER_EGRESS_SAVINGS: '0' });
    });

    it('matches If-None-Match lists and weak forms', () => {
        expect(matchesIfNoneMatch('"a", W/"b"', 'W/"b"')).toBe(true);
        expect(matchesIfNoneMatch('"b"', 'W/"b"')).toBe(true);
        expect(matchesIfNoneMatch('*', 'W/"b"')).toBe(true);
        expect(matchesIfNoneMatch('"c"', 'W/"b"')).toBe(false);
        expect(matchesIfNoneMatch(undefined, 'W/"b"')).toBe(false);
    });

});
