import { describe, expect, it } from "vitest";

import {
    classifySocketPacket,
    classifyUserAgent,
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
