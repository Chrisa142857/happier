import { afterEach, describe, expect, it, vi } from "vitest";

describe("flushServerSentry", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.resetModules();
        vi.doUnmock("./sentryModule");
    });

    it("returns after its timeout even when Sentry.close never settles", async () => {
        vi.useFakeTimers();
        const close = vi.fn(() => new Promise<boolean>(() => {}));
        vi.doMock("./sentryModule", async (importOriginal) => ({
            ...(await importOriginal<typeof import("./sentryModule")>()),
            getActiveSentry: () => ({ close }),
        }));
        const { flushServerSentry } = await import("./sentry");
        let done = false;
        void flushServerSentry(2_000).then(() => { done = true; });
        await vi.advanceTimersByTimeAsync(1_999);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toBe(true);
        expect(close).toHaveBeenCalledWith(2_000);
    });

    it("does nothing when Sentry is not loaded", async () => {
        vi.doMock("./sentryModule", async (importOriginal) => ({
            ...(await importOriginal<typeof import("./sentryModule")>()),
            getActiveSentry: () => null,
        }));
        const { flushServerSentry } = await import("./sentry");
        await expect(flushServerSentry(10)).resolves.toBeUndefined();
    });
});
