import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import {
    classifySocketPacket,
    buildEgressReport,
    classifyUserAgent,
    enableHttpEgressAccounting,
    resetEgressCounters,
    resolveEgressReportIntervalMs,
} from "./egressAccounting";
import { resolveSocketPerMessageDeflateOptions } from "../api/socket/socketPerMessageDeflate";

describe("egress accounting", () => {
    it("is off unless an interval is configured, with a 10 second floor", () => {
        expect(resolveEgressReportIntervalMs({})).toBeNull();
        expect(resolveEgressReportIntervalMs({ HAPPIER_EGRESS_REPORT_INTERVAL_MS: "abc" })).toBeNull();
        expect(resolveEgressReportIntervalMs({ HAPPIER_EGRESS_REPORT_INTERVAL_MS: "600000" })).toBe(600000);
        expect(resolveEgressReportIntervalMs({ HAPPIER_EGRESS_REPORT_INTERVAL_MS: "5" })).toBe(10000);
    });

    it("classifies user agents", () => {
        expect(classifyUserAgent(undefined)).toBe("unknown");
        expect(classifyUserAgent("node-XMLHttpRequest")).toBe("cli");
        expect(classifyUserAgent("Happier/1 CFNetwork/1490 Darwin/23")).toBe("ios-app");
        expect(classifyUserAgent("Mozilla/5.0 (Macintosh)")).toBe("browser");
    });

    it("reads the update type from an encoded event packet", () => {
        expect(classifySocketPacket('2["update",{"id":"x","body":{"t":"new-message","sid":"s"}}]')).toBe("update:new-message");
        expect(classifySocketPacket('2["ping"]')).toBe("ping");
        expect(classifySocketPacket("garbage")).toBe("other");
        expect(classifySocketPacket('2["ephemeral",{"type":"<script> or a long client string"}]')).toBe("ephemeral");
    });
});

describe("HTTP egress by route", () => {
    it("keys matched routes by pattern and puts unmatched paths in one bucket", async () => {
        vi.stubEnv("HAPPIER_EGRESS_REPORT_INTERVAL_MS", "60000");
        const app = Fastify();
        try {
            resetEgressCounters();
            enableHttpEgressAccounting(app);
            app.get("/v1/sessions/:id", () => ({ ok: true }));
            const base = await app.listen({ port: 0, host: "127.0.0.1" });
            await (await fetch(`${base}/v1/sessions/abc`)).text();
            for (let i = 0; i < 5; i++) await (await fetch(`${base}/scan/${"x".repeat(i + 1)}?q=${i}`)).text();
            const keys = (buildEgressReport().http as Array<{ key: string; n: number }>).map((e) => [e.key, e.n]);
            expect(keys).toEqual(expect.arrayContaining([["GET /v1/sessions/:id", 1], ["GET (unmatched)", 5]]));
            expect(keys).toHaveLength(2);
        } finally {
            await app.close();
            resetEgressCounters();
            vi.unstubAllEnvs();
        }
    });
});

describe("socket permessage-deflate option", () => {
    it("is off by default and on with a threshold when enabled", () => {
        expect(resolveSocketPerMessageDeflateOptions({})).toEqual({});
        expect(resolveSocketPerMessageDeflateOptions({ HAPPIER_SOCKET_PER_MESSAGE_DEFLATE: "1" })).toEqual({ perMessageDeflate: { threshold: 1024 } });
        expect(resolveSocketPerMessageDeflateOptions({
            HAPPIER_SOCKET_PER_MESSAGE_DEFLATE: "true",
            HAPPIER_SOCKET_PER_MESSAGE_DEFLATE_THRESHOLD: "256",
        })).toEqual({ perMessageDeflate: { threshold: 256 } });
    });
});

describe("socket egress by client", () => {
    it("keeps only known client types in the key", async () => {
        vi.stubEnv("HAPPIER_EGRESS_REPORT_INTERVAL_MS", "60000");
        resetEgressCounters();
        const { trackSocketEgress } = await import("./egressAccounting");
        const listeners: Array<(packet: { type?: string; data?: unknown }) => void> = [];
        const fakeSocket = (clientType: unknown) => {
            const socket = { conn: { on: (_event: string, listener: (packet: { type?: string; data?: unknown }) => void) => listeners.push(listener) } };
            trackSocketEgress(socket as never, { clientType: clientType as string, userAgent: undefined });
        };
        fakeSocket("user-scoped");
        fakeSocket("x".repeat(5000));
        fakeSocket({ nested: true });
        for (const listener of listeners) listener({ type: "message", data: '2["ping"]' });
        const keys = (buildEgressReport().socketByClient as Array<{ key: string }>).map((entry) => entry.key).sort();
        expect(keys).toEqual(["other/unknown", "user-scoped/unknown"]);
        resetEgressCounters();
        vi.unstubAllEnvs();
    });
});
