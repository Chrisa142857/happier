import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDbMocks, installDbModuleMock } from "../testkit/dbMocks";
import { createInTxHarness } from "../testkit/txHarness";
import { createFakeSocket, getSocketHandler } from "../testkit/socketHarness";

const emitUpdate = vi.fn();
const emitEphemeral = vi.fn();
const buildUpdateMachineUpdate = vi.fn((_machineId: string, updSeq: number, updId: string) => ({
    id: updId,
    seq: updSeq,
    body: { t: "update-machine" },
}));

vi.mock("@/app/events/eventRouter", () => ({
    eventRouter: { emitUpdate, emitEphemeral },
    buildUpdateMachineUpdate,
    buildMachineActivityEphemeral: vi.fn(() => ({ t: "machine-activity" })),
}));

const randomKeyNaked = vi.fn(() => "upd-id");
vi.mock("@/utils/keys/randomKeyNaked", () => ({ randomKeyNaked }));

const markAccountChanged = vi.fn(async () => 321);
vi.mock("@/app/changes/markAccountChanged", () => ({ markAccountChanged }));

vi.mock("@/app/monitoring/metrics2", () => ({
    machineAliveEventsCounter: { inc: vi.fn() },
    websocketEventsCounter: { inc: vi.fn() },
}));

vi.mock("@/utils/logging/log", () => ({ log: vi.fn() }));

vi.mock("@/app/presence/sessionCache", () => ({
    activityCache: {
        isMachineValid: vi.fn(async () => true),
        queueMachineUpdate: vi.fn(),
    },
}));

let machineRevokedAt: Date | null = null;
let machineReplacedByMachineId: string | null = null;
const txDbMocks = createDbMocks({
    machine: ["findFirst", "updateMany"],
} as const);

installDbModuleMock(() => ({ db: txDbMocks.db }));

vi.mock("@/storage/inTx", () => {
    const { inTx, afterTx } = createInTxHarness(() => ({
            machine: txDbMocks.db.machine,
    }));

    return { afterTx, inTx };
});

describe("machineUpdateHandler sender echo", () => {

    beforeEach(() => {
        vi.clearAllMocks();
        machineRevokedAt = null;
        machineReplacedByMachineId = null;
        txDbMocks.reset();
        txDbMocks.db.machine.findFirst.mockImplementation(async (args: any) => {
            if (args?.select?.metadataVersion) {
                return {
                    metadataVersion: 1,
                    metadata: "old-meta",
                    revokedAt: machineRevokedAt,
                    replacedByMachineId: machineReplacedByMachineId,
                };
            }
            if (args?.select?.daemonStateVersion) {
                return {
                    daemonStateVersion: 2,
                    daemonState: "old-state",
                    revokedAt: machineRevokedAt,
                    replacedByMachineId: machineReplacedByMachineId,
                };
            }
            if (args?.select?.dataEncryptionKey) {
                return machineRevokedAt || machineReplacedByMachineId ? null : { dataEncryptionKey: null };
            }
            return null;
        });
        txDbMocks.db.machine.updateMany.mockResolvedValue({ count: 1 });
    });

    const connection = { connectionType: "machine-scoped", machineId: "m1" } as any;

    it.each([
        ["machine-update-metadata", { machineId: "m1", metadata: "new-meta", expectedVersion: 1 }],
        ["machine-update-state", { machineId: "m1", daemonState: "new-state", expectedVersion: 2 }],
    ])("skips the sender's own %s echo", async (event, payload) => {
        const { machineUpdateHandler } = await import("./machineUpdateHandler");
        const socket = createFakeSocket({ data: { clientType: "machine-scoped", machineId: "m1" } });
        machineUpdateHandler("u1", socket as any, connection);
        const callback = vi.fn();
        await getSocketHandler(socket, event)(payload, callback);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ result: "success" }));
        expect(emitUpdate).toHaveBeenCalledTimes(1);
        expect(emitUpdate.mock.calls[0]![0]).toMatchObject({
            recipientFilter: { type: "machine-scoped-only", machineId: "m1" },
            skipSenderConnection: connection,
        });
    });

    it("keeps the echo when egress savings are off", async () => {
        vi.stubEnv("HAPPIER_EGRESS_SAVINGS", "0");
        try {
            const { machineUpdateHandler } = await import("./machineUpdateHandler");
            const socket = createFakeSocket({ data: { clientType: "machine-scoped", machineId: "m1" } });
            machineUpdateHandler("u1", socket as any, connection);
            await getSocketHandler(socket, "machine-update-state")({ machineId: "m1", daemonState: "s", expectedVersion: 2 }, vi.fn());
            expect(emitUpdate.mock.calls[0]![0].skipSenderConnection).toBeUndefined();
        } finally {
            vi.unstubAllEnvs();
        }
    });
});
