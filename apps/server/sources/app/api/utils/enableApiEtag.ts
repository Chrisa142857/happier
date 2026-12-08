import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

import { isEgressSavingsEnabled } from '@/app/monitoring/egressSavings';
import { isServerApiRequestPath } from './serverApiPath';

/**
 * Conditional GET for JSON API reads.
 *
 * Every successful API GET with an in-memory body gets a weak content-hash ETag (weak because
 * gzip and br encodings of the same body share it) and
 * `Cache-Control: private, no-cache`, so browsers and the iOS URL cache revalidate instead of
 * re-downloading an unchanged session list, machine list or record page. A matching
 * `If-None-Match` gets an empty 304. The hash covers the exact body the account would receive, so a
 * match can never serve stale or another account's data. Clients that never send `If-None-Match`
 * (the CLI, fetches with `cache: 'no-store'`) see no change apart from the two headers.
 */
/** @fastify/compress default threshold, kept by enableApiCompression. */
const COMPRESSION_THRESHOLD_BYTES = 1024;

export function enableApiEtag(app: FastifyInstance<any, any, any, any>, env: NodeJS.ProcessEnv = process.env): void {
    if (!isEgressSavingsEnabled(env)) return;
    app.addHook('onSend', async (request, reply, payload) => {
        if (request.method !== 'GET' || reply.statusCode !== 200) return payload;
        if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
        if (!isServerApiRequestPath(request.url)) return payload;
        if (reply.hasHeader('etag')) return payload;
        const cacheControl = reply.getHeader('cache-control');
        if (typeof cacheControl === 'string' && /no-store/i.test(cacheControl)) return payload;

        const contentType = String(reply.getHeader('content-type') ?? '');
        const etag = `W/"${createHash('sha256').update(contentType).update('\0').update(payload).digest('base64url').slice(0, 32)}"`;
        reply.header('etag', etag);
        if (cacheControl === undefined) reply.header('cache-control', 'private, no-cache');
        const vary = reply.getHeader('vary');
        const varyText = Array.isArray(vary) ? vary.join(', ') : vary === undefined ? '' : String(vary);
        if (!/(^|,)\s*(authorization|\*)\s*(,|$)/i.test(varyText)) {
            reply.header('vary', varyText ? `${varyText}, Authorization` : 'Authorization');
        }
        // A body this large may be compressed per request, so its representation varies with
        // Accept-Encoding. Saying so on every such 200 (compressed or not) and on its 304 keeps the
        // two Vary headers identical, as RFC 9110 15.4.5 asks, whatever @fastify/compress decides.
        const bodyBytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length;
        if (bodyBytes >= COMPRESSION_THRESHOLD_BYTES) {
            const current = String(reply.getHeader('vary') ?? '');
            if (!/(^|,)\s*(accept-encoding|\*)\s*(,|$)/i.test(current)) {
                reply.header('vary', current ? `${current}, accept-encoding` : 'accept-encoding');
            }
        }

        if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
            reply.code(304);
            reply.removeHeader('content-length');
            reply.removeHeader('content-type');
            // `null`, not '', so Fastify does not put `Content-Length: 0` back on the 304.
            return null;
        }
        return payload;
    });
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
    if (header === undefined) return false;
    const raw = Array.isArray(header) ? header.join(',') : header;
    const bare = etag.replace(/^W\//, '');
    return raw.split(',').some((candidate) => {
        const value = candidate.trim();
        return value === '*' || value.replace(/^W\//, '') === bare;
    });
}
