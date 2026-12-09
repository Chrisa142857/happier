import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";

import { applyEnvValues, restoreEnv, snapshotEnv } from "@/testkit/env";
import { accountWriteLaneKey, transactionWriteLanes } from "@/storage/transactionRetryGate";

// Replace only the persistence boundary with a real, isolated PostgreSQL client.
const boundary = vi.hoisted(() => ({ client: null as PrismaClient | null }));
vi.mock("@/storage/db", () => ({ db: new Proxy({}, {
    get: (_target, key) => {
        const client = boundary.client!;
        const value = Reflect.get(client, key);
        return typeof value === "function" ? value.bind(client) : value;
    },
}) }));

const databaseUrl = process.env.HAPPIER_TEST_POSTGRES_DATABASE_URL;
const serverRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe.skipIf(!databaseUrl)("session publisher presence on PostgreSQL", () => {
    const schema = `publisher_presence_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(databaseUrl ?? "postgresql://localhost/unused");
    url.searchParams.set("schema", schema);
    const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    const envSnapshot = snapshotEnv();

    beforeAll(async () => {
        // The account write lane exists only on Postgres with the retry gate on; do not inherit them.
        applyEnvValues({
            HAPPIER_DB_PROVIDER: "postgres",
            HAPPY_DB_PROVIDER: undefined,
            HAPPIER_DB_TX_SERIALIZE_CONFLICT_RETRIES: "true",
            HAPPY_DB_TX_SERIALIZE_CONFLICT_RETRIES: undefined,
        });
        execFileSync("yarn", ["-s", "prisma", "migrate", "deploy"], {
            cwd: serverRoot,
            env: { ...process.env, DATABASE_URL: url.toString() },
            stdio: "pipe",
        });
        boundary.client = client;
    }, 120_000);
    afterAll(async () => {
        restoreEnv(envSnapshot);
        await client.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await client.$disconnect();
    });

    it("runs a current-publisher transaction in the account's write lane", async () => {
        const { createSessionPublisherPresence } = await import("@/app/presence/sessionPublisherPresence");
        const owner = await client.account.create({ data: { publicKey: `pk-${randomUUID()}` }, select: { id: true } });
        const machineId = `machine-${randomUUID()}`;
        await client.machine.create({ data: { id: machineId, accountId: owner.id, metadata: "{}" } });
        const session = await client.session.create({
            data: { accountId: owner.id, tag: `session-${randomUUID()}`, metadata: "{}" },
            select: { id: true },
        });
        await client.accessKey.create({ data: { accountId: owner.id, machineId, sessionId: session.id, data: "encrypted" } });
        const binding = { accountId: owner.id, machineId, sessionId: session.id };
        const presence = createSessionPublisherPresence();
        const socket = {};
        const registered = await presence.registerPublisher({
            socket,
            binding,
            completeActivitySnapshot: { state: "idle", activeCount: 0 },
        });
        expect(registered.status).toBe("registered");

        // Another write of the same account (a message send, a queue enqueue) holds the lane.
        const releaseLane = await transactionWriteLanes.acquire(accountWriteLaneKey(owner.id), 60_000);
        const acquire = vi.spyOn(transactionWriteLanes, "acquire");
        const action = vi.fn(async () => "materialized");
        const run = presence.runAsCurrentPublisherInTx({
            socket,
            binding,
            deadlineAtMs: Date.now() + 10_000,
            action,
        });
        // Once it is queued behind the held lane, only a release (or the 10s cap) lets it run.
        await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(accountWriteLaneKey(owner.id), expect.any(Number)));
        expect(action.mock.calls.length).toBe(0);

        releaseLane();
        await expect(run).resolves.toEqual({ status: "current", value: "materialized" });
        expect(action.mock.calls.length).toBe(1);
        acquire.mockRestore();
    });
});
