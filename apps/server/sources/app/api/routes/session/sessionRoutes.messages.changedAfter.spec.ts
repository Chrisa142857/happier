import { beforeEach, describe, expect, it } from "vitest";

import {
    catchupFetchesInc,
    catchupReturnedInc,
    checkSessionAccess,
    createSessionRouteTestBuilder,
    resetSessionRouteMocks,
    sessionMessageFindMany,
} from "./sessionRoutes.testkit";

describe("sessionRoutes v1 messages changedAfter", () => {
    beforeEach(() => {
        resetSessionRouteMocks();
        checkSessionAccess.mockReset();
        sessionMessageFindMany.mockReset();
    });

    it("returns rows below beforeSeq edited after the given time, oldest seq first, and echoes changedAfter", async () => {
        checkSessionAccess.mockResolvedValue({ level: "owner" });
        const created = new Date(1_000);
        const edited = new Date(9_000);
        sessionMessageFindMany.mockResolvedValue([
            { id: "m2", seq: 2, localId: "l2", sidechainId: null, messageRole: "agent", content: { t: "encrypted", c: "c2" }, createdAt: created, updatedAt: edited },
        ]);

        const route = await createSessionRouteTestBuilder("GET", "/v1/sessions/:sessionId/messages");
        const { response: res } = await route.invoke({
            params: { sessionId: "s1" },
            query: { beforeSeq: 40, changedAfter: 5_000, limit: 100 },
        });

        expect(sessionMessageFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    sessionId: "s1",
                    sidechainId: null,
                    seq: { lt: 40 },
                    updatedAt: { gt: new Date(5_000) },
                    rowRevision: { gt: 0 },
                },
                orderBy: { seq: "asc" },
                take: 101,
            }),
        );
        expect(res).toEqual({
            messages: [
                { id: "m2", seq: 2, content: { t: "encrypted", c: "c2" }, localId: "l2", messageRole: "agent", createdAt: 1_000, updatedAt: 9_000 },
            ],
            hasMore: false,
            nextBeforeSeq: null,
            nextAfterSeq: null,
            changedAfter: 5_000,
        });
    });

    it("reports hasMore when more rows changed than the limit", async () => {
        checkSessionAccess.mockResolvedValue({ level: "owner" });
        const t = new Date(9_000);
        sessionMessageFindMany.mockResolvedValue([1, 2, 3].map((seq) => ({
            id: `m${seq}`, seq, localId: null, sidechainId: null, messageRole: "agent", content: { t: "encrypted", c: `c${seq}` }, createdAt: t, updatedAt: t,
        })));

        const route = await createSessionRouteTestBuilder("GET", "/v1/sessions/:sessionId/messages");
        const { response: res } = await route.invoke({
            params: { sessionId: "s1" },
            query: { changedAfter: 1, limit: 2, scope: "all" },
        });

        expect(sessionMessageFindMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { sessionId: "s1", updatedAt: { gt: new Date(1) }, rowRevision: { gt: 0 } }, take: 3 }),
        );
        expect((res as any).messages.map((m: any) => m.id)).toEqual(["m1", "m2"]);
        expect((res as any).hasMore).toBe(true);
        expect((res as any).nextAfterSeq).toBe(2);
    });

    it("bounds the edit lookup by both afterSeq and beforeSeq", async () => {
        checkSessionAccess.mockResolvedValue({ level: "owner" });
        sessionMessageFindMany.mockResolvedValue([]);
        const route = await createSessionRouteTestBuilder("GET", "/v1/sessions/:sessionId/messages");
        const { response: res } = await route.invoke({ params: { sessionId: "s1" }, query: { changedAfter: 7, afterSeq: 10, beforeSeq: 40 } });
        expect(sessionMessageFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { sessionId: "s1", sidechainId: null, seq: { gt: 10, lt: 40 }, updatedAt: { gt: new Date(7) }, rowRevision: { gt: 0 } },
            }),
        );
        expect((res as any).changedAfter).toBe(7);
    });

    it("rejects changedAfter combined with role filters or the turn projection", async () => {
        checkSessionAccess.mockResolvedValue({ level: "owner" });
        const route = await createSessionRouteTestBuilder("GET", "/v1/sessions/:sessionId/messages");

        const withProjection = await route.invoke({ params: { sessionId: "s1" }, query: { changedAfter: 1, projection: "turns" } });
        expect(withProjection.reply.code).toHaveBeenCalledWith(400);

        const withRole = await route.invoke({ params: { sessionId: "s1" }, query: { changedAfter: 1, role: "user" } });
        expect(withRole.reply.code).toHaveBeenCalledWith(400);

        expect(sessionMessageFindMany).not.toHaveBeenCalled();
    });

    it("rejects a changedAfter past the year 9999 at the schema", async () => {
        const route = await createSessionRouteTestBuilder("GET", "/v1/sessions/:sessionId/messages");
        const querystring = (route.app.routes.get("GET /v1/sessions/:sessionId/messages") as any).opts.schema.querystring;
        expect(querystring.safeParse({ changedAfter: "253402300799999" }).success).toBe(true);
        expect(querystring.safeParse({ changedAfter: "253402300800000" }).success).toBe(false);
        expect(querystring.safeParse({ changedAfter: "1e300" }).success).toBe(false);
    });

    it("does not count an edit catch-up as an afterSeq follow-up fetch", async () => {
        checkSessionAccess.mockResolvedValue({ level: "owner" });
        sessionMessageFindMany.mockResolvedValue([]);
        catchupFetchesInc.mockClear();
        catchupReturnedInc.mockClear();
        const route = await createSessionRouteTestBuilder("GET", "/v1/sessions/:sessionId/messages");
        await route.invoke({ params: { sessionId: "s1" }, query: { changedAfter: 7, afterSeq: 10 } });
        expect(catchupFetchesInc).not.toHaveBeenCalled();
        expect(catchupReturnedInc).not.toHaveBeenCalled();
        await route.invoke({ params: { sessionId: "s1" }, query: { afterSeq: 10 } });
        expect(catchupFetchesInc).toHaveBeenCalledTimes(1);
    });
});
