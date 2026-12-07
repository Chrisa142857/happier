/**
 * Opt-in WebSocket permessage-deflate for the Socket.IO server.
 *
 * Socket.IO leaves WebSocket compression off by default, so every `update` frame (encrypted
 * transcript rows included) goes out at full size, while the polling transport and the HTTP API are
 * already compressed. Encrypted payloads are base64 text, so deflate recovers roughly the base64
 * overhead plus the JSON envelope, which matters on hosting that bills outbound bandwidth.
 *
 * `HAPPIER_SOCKET_PER_MESSAGE_DEFLATE=1` turns it on. Clients that do not offer the extension during
 * the handshake keep receiving uncompressed frames, so this is safe for every released client.
 *
 * `HAPPIER_SOCKET_PER_MESSAGE_DEFLATE_THRESHOLD` (default 1024) is passed to ws, but ws 8 only applies
 * it when no_context_takeover was negotiated. Released clients do not ask for that, so in practice
 * every frame is compressed, small ones included. The cost is CPU per frame and one zlib context
 * kept for the lifetime of each WebSocket connection.
 * Measured with ws 8.21 and encrypted transcript frames: about 0.37 MB of server RSS per connection
 * (0.02 MB with it off) for about 28% fewer bytes on the wire. A relay with tens of connections pays a
 * few MB; one with thousands should leave it off or lower serverMaxWindowBits.
 */
export function resolveSocketPerMessageDeflateOptions(env: NodeJS.ProcessEnv): { perMessageDeflate?: { threshold: number } } {
    const raw = (env.HAPPIER_SOCKET_PER_MESSAGE_DEFLATE ?? "").trim().toLowerCase();
    if (!["1", "true", "yes", "on"].includes(raw)) return {};
    const thresholdRaw = Number.parseInt((env.HAPPIER_SOCKET_PER_MESSAGE_DEFLATE_THRESHOLD ?? "").trim(), 10);
    const threshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? thresholdRaw : 1024;
    return { perMessageDeflate: { threshold } };
}
