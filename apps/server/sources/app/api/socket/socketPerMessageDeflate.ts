/**
 * Opt-in WebSocket permessage-deflate for the Socket.IO server.
 *
 * Socket.IO leaves WebSocket compression off by default, so every `update` frame (encrypted
 * transcript rows included) goes out at full size, while the polling transport and the HTTP API are
 * already compressed. Encrypted payloads are base64 text, so deflate recovers roughly the base64
 * overhead plus the JSON envelope, which matters on hosting that bills outbound bandwidth.
 *
 * `HAPPIER_SOCKET_PER_MESSAGE_DEFLATE=1` turns it on for frames of at least
 * `HAPPIER_SOCKET_PER_MESSAGE_DEFLATE_THRESHOLD` bytes (default 1024). Clients that do not offer the
 * extension during the handshake keep receiving uncompressed frames, so this is safe for every
 * released client. The cost is one zlib context per WebSocket connection.
 */
export function resolveSocketPerMessageDeflateOptions(env: NodeJS.ProcessEnv): { perMessageDeflate?: { threshold: number } } {
    const raw = (env.HAPPIER_SOCKET_PER_MESSAGE_DEFLATE ?? "").trim().toLowerCase();
    if (!["1", "true", "yes", "on"].includes(raw)) return {};
    const thresholdRaw = Number.parseInt((env.HAPPIER_SOCKET_PER_MESSAGE_DEFLATE_THRESHOLD ?? "").trim(), 10);
    const threshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? thresholdRaw : 1024;
    return { perMessageDeflate: { threshold } };
}
