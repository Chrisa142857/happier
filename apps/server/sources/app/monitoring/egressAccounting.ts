import type { FastifyInstance } from "fastify";
import type { Socket } from "socket.io";

import { log } from "@/utils/logging/log";

/**
 * Opt-in outbound byte accounting for self-hosted relays on metered hosting.
 *
 * Enabled by `HAPPIER_EGRESS_REPORT_INTERVAL_MS` (for example `600000`). Every interval the server
 * logs one `egress report` line that splits the bytes it sent by HTTP route and by Socket.IO
 * client kind and update type, so an operator can see which traffic their bandwidth goes to.
 *
 * HTTP bytes are measured on the TCP socket (`bytesWritten` delta across the request), so they are
 * the post-compression bytes actually written, headers included. Socket.IO bytes are measured on the
 * engine packets before WebSocket framing and before permessage-deflate, so with compression enabled
 * the real wire bytes are lower than the socket figures.
 */

type Counter = { bytes: number; count: number };

const httpByRoute = new Map<string, Counter>();
const socketByClient = new Map<string, Counter>();
const socketByEvent = new Map<string, Counter>();

let reportTimer: ReturnType<typeof setInterval> | null = null;

export function resolveEgressReportIntervalMs(env: NodeJS.ProcessEnv = process.env): number | null {
    const raw = (env.HAPPIER_EGRESS_REPORT_INTERVAL_MS ?? "").trim();
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.max(10_000, parsed);
}

function add(map: Map<string, Counter>, key: string, bytes: number): void {
    const existing = map.get(key);
    if (existing) {
        existing.bytes += bytes;
        existing.count += 1;
        return;
    }
    if (map.size >= MAX_KEYS_PER_MAP && key !== "(other)") {
        add(map, "(other)", bytes);
        return;
    }
    map.set(key, { bytes, count: 1 });
}

/** Coarse user-agent class: enough to tell the web app, the phone app and the CLI apart. */
export function classifyUserAgent(userAgent: string | undefined): string {
    if (!userAgent) return "unknown";
    if (userAgent.startsWith("node-XMLHttpRequest") || userAgent.startsWith("node") || userAgent.includes("undici")) return "cli";
    if (userAgent.includes("CFNetwork") || userAgent.includes("Darwin")) return "ios-app";
    if (userAgent.includes("okhttp")) return "android-app";
    if (userAgent.includes("Mozilla")) return "browser";
    return "other";
}

/**
 * The update type of an encoded Socket.IO event packet, read from its head only, for example
 * `update:new-message` or `ephemeral:usage`. Unknown shapes fall back to the event name.
 */
export function classifySocketPacket(data: string): string {
    const head = data.slice(0, 400);
    const eventMatch = /^\d+(?:[^[]*)\["([^"]+)"/.exec(head);
    const eventName = eventMatch && SAFE_KEY_PART.test(eventMatch[1]!) ? eventMatch[1]! : "other";
    const typeMatch = /"t":"([^"]+)"/.exec(head) ?? /"type":"([^"]+)"/.exec(head);
    // The head can hold text a client sent that the server relays, so only identifier-like names
    // become report keys.
    return typeMatch && SAFE_KEY_PART.test(typeMatch[1]!) ? `${eventName}:${typeMatch[1]}` : eventName;
}

const SAFE_KEY_PART = /^[A-Za-z][A-Za-z0-9_.:-]{0,47}$/;
/** Distinct keys kept per report interval; later new keys are counted under `(other)`. */
const MAX_KEYS_PER_MAP = 200;

function packetDataBytes(data: unknown): number {
    if (typeof data === "string") return Buffer.byteLength(data);
    if (data instanceof ArrayBuffer) return data.byteLength;
    if (ArrayBuffer.isView(data)) return data.byteLength;
    return 0;
}

/** Normalizes a route pattern so per-id URLs share one bucket. */
function routeKey(method: string, routeUrl: string | undefined): string {
    if (routeUrl) return `${method} ${routeUrl}`;
    // Unmatched requests (404s, scanners) would otherwise create one map key per raw path.
    return `${method} (unmatched)`;
}

export function enableHttpEgressAccounting(app: FastifyInstance<any, any, any, any>): void {
    if (resolveEgressReportIntervalMs() === null) return;
    app.addHook("onRequest", async (request) => {
        const socket = request.raw.socket;
        (request as unknown as { __egressStart?: number }).__egressStart = socket ? socket.bytesWritten : 0;
    });
    app.addHook("onResponse", async (request) => {
        const start = (request as unknown as { __egressStart?: number }).__egressStart;
        const socket = request.raw.socket;
        if (typeof start !== "number" || !socket) return;
        const bytes = Math.max(0, socket.bytesWritten - start);
        const routeUrl = (request as unknown as { routeOptions?: { url?: string } }).routeOptions?.url;
        add(httpByRoute, routeKey(request.method, routeUrl), bytes);
    });
    ensureReportTimer();
}

const KNOWN_CLIENT_TYPES: ReadonlySet<unknown> = new Set(["user-scoped", "session-scoped", "machine-scoped"]);

export function trackSocketEgress(socket: Socket, meta: { clientType: string; userAgent: string | undefined }): void {
    if (resolveEgressReportIntervalMs() === null) return;
    // clientType comes from the handshake unchecked; keep only the known kinds as key parts.
    const clientType = KNOWN_CLIENT_TYPES.has(meta.clientType) ? meta.clientType : "other";
    const clientKey = `${clientType}/${classifyUserAgent(meta.userAgent)}`;
    const engineSocket = socket.conn as unknown as {
        on(event: "packetCreate", listener: (packet: { type?: string; data?: unknown }) => void): void;
    };
    engineSocket.on("packetCreate", (packet) => {
        const bytes = packetDataBytes(packet?.data) + 1;
        add(socketByClient, clientKey, bytes);
        if (packet?.type === "message" && typeof packet.data === "string") {
            add(socketByEvent, classifySocketPacket(packet.data), bytes);
        } else {
            add(socketByEvent, `engine:${packet?.type ?? "unknown"}`, bytes);
        }
    });
    ensureReportTimer();
}

function topEntries(map: Map<string, Counter>, limit: number): Array<{ key: string; kb: number; n: number }> {
    return [...map.entries()]
        .sort((a, b) => b[1].bytes - a[1].bytes)
        .slice(0, limit)
        .map(([key, value]) => ({ key, kb: Math.round(value.bytes / 102.4) / 10, n: value.count }));
}

function sumBytes(map: Map<string, Counter>): number {
    let total = 0;
    for (const value of map.values()) total += value.bytes;
    return total;
}

export function buildEgressReport(): Record<string, unknown> {
    return {
        httpTotalKb: Math.round(sumBytes(httpByRoute) / 1024),
        socketTotalKb: Math.round(sumBytes(socketByClient) / 1024),
        http: topEntries(httpByRoute, 15),
        socketByClient: topEntries(socketByClient, 10),
        socketByEvent: topEntries(socketByEvent, 15),
    };
}

export function resetEgressCounters(): void {
    httpByRoute.clear();
    socketByClient.clear();
    socketByEvent.clear();
}

function ensureReportTimer(): void {
    if (reportTimer) return;
    const intervalMs = resolveEgressReportIntervalMs();
    if (intervalMs === null) return;
    reportTimer = setInterval(() => {
        const report = buildEgressReport();
        resetEgressCounters();
        if (report.httpTotalKb === 0 && report.socketTotalKb === 0) return;
        log({ module: "egress" }, `egress report ${JSON.stringify(report)}`);
    }, intervalMs);
    reportTimer.unref?.();
}
