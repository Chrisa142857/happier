import { beforeEach, describe, expect, it, vi } from 'vitest';

const activeServerSnapshot = vi.hoisted(() => ({
    serverId: 'srv-active',
    serverUrl: 'https://active.example.test',
    generation: 0,
}));

const storageState = vi.hoisted(() => ({
    profileScope: { serverId: 'srv-active', accountId: 'account-1' } as null | { serverId: string; accountId: string },
    sessions: {} as Record<string, { serverId?: string }>,
    sessionListViewDataByServerId: {} as Record<string, Array<{ type: 'session'; session: { id: string } }> | null>,
}));

vi.mock('@/sync/domains/server/serverRuntime', () => ({
    getActiveServerSnapshot: () => activeServerSnapshot,
}));

vi.mock('@/sync/domains/state/storageStateReaderBridge', () => ({
    readRegisteredStorageState: () => storageState,
}));

describe('transcript cache scope key per session', () => {
    beforeEach(() => {
        storageState.profileScope = { serverId: 'srv-active', accountId: 'account-1' };
        storageState.sessions = {};
        storageState.sessionListViewDataByServerId = {};
    });

    it('uses the active server and account for a session that lives there', async () => {
        const { resolveTranscriptPageCacheScopeKey } = await import('./persistentTranscriptPageCacheStore');
        storageState.sessions = { here: { serverId: 'srv-active' } };
        const active = resolveTranscriptPageCacheScopeKey();
        expect(active).not.toBeNull();
        expect(resolveTranscriptPageCacheScopeKey('here')).toBe(active);
        // A session this device knows nothing about is requested from the active server.
        expect(resolveTranscriptPageCacheScopeKey('unknown')).toBe(active);
    });

    it('has no cache for a session whose requests go to another server', async () => {
        const { resolveTranscriptPageCacheScopeKey } = await import('./persistentTranscriptPageCacheStore');
        storageState.sessions = { elsewhere: { serverId: 'srv-other' } };
        storageState.sessionListViewDataByServerId = { 'srv-other': [{ type: 'session', session: { id: 'listed-elsewhere' } }] };
        expect(resolveTranscriptPageCacheScopeKey('elsewhere')).toBeNull();
        expect(resolveTranscriptPageCacheScopeKey('listed-elsewhere')).toBeNull();
    });
});
