import type * as SentryNode from "@sentry/node";

export type SentryNodeModule = typeof SentryNode;

let loaded: SentryNodeModule | null = null;
let loading: Promise<SentryNodeModule> | null = null;

/**
 * `@sentry/node` pulls in OpenTelemetry and about 1,400 files. When no DSN is set it is
 * never used, so it is only loaded once Sentry is actually being initialized.
 */
export function getLoadedSentryModule(): SentryNodeModule | null {
    return loaded;
}

export function loadSentryModule(): Promise<SentryNodeModule> {
    if (loaded) return Promise.resolve(loaded);
    loading ??= import("@sentry/node").then((mod) => {
        loaded = mod;
        return mod;
    });
    return loading;
}

/** Returns the Sentry module only when it is loaded and a client has been initialized. */
export function getActiveSentry(): SentryNodeModule | null {
    const sentry = loaded;
    if (!sentry) return null;
    return sentry.getClient() ? sentry : null;
}
