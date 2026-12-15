import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type {
  AppendOperationEventInput,
  OperationExecutionResult,
  OperationRecord,
  OperationType,
} from "./operation.types";

const implementationUrl = new URL("./operations-worker.service.ts", import.meta.url);
const modulePath = `./${["operations", "worker"].join("-")}.service`;

type RepositoryLike = {
  failExhaustedOperations: () => Promise<OperationRecord[]>;
  failStaleQueuedRestarts: () => Promise<OperationRecord[]>;
  claimNext: (workerId: string, leaseSeconds: number) => Promise<OperationRecord | null>;
  appendEvent: (
    operationId: string,
    input: AppendOperationEventInput,
  ) => Promise<unknown>;
  heartbeat: (
    operationId: string,
    workerId: string,
    leaseSeconds: number,
  ) => Promise<OperationRecord | null>;
  markSucceeded: (
    operationId: string,
    workerId: string,
    result: unknown,
    resourceId?: string | null,
    status?: "Succeeded" | "RolledBack",
  ) => Promise<OperationRecord | null>;
  markFailed: (
    operationId: string,
    workerId: string,
    code: string,
    message: string,
  ) => Promise<OperationRecord | null>;
  scheduleRetry: (
    operationId: string,
    workerId: string,
    nextAttemptAt: Date,
    code: string,
    message: string,
  ) => Promise<OperationRecord | null>;
};

type Executor = {
  types: readonly OperationType[];
  execute: (operation: OperationRecord) => Promise<OperationExecutionResult>;
};

type RegistryLike = {
  resolve: (type: OperationType) => Executor;
};

type WorkerLike = {
  processNext: (
    workerId: string,
    leaseSeconds: number,
  ) => Promise<OperationRecord | null>;
};

type WorkerModule = {
  OperationsWorkerService: new (
    repository: RepositoryLike,
    registry: RegistryLike,
  ) => WorkerLike;
};

async function loadWorkerModule() {
  const imported = (await import(modulePath)) as unknown;
  return imported as WorkerModule;
}

const operation: OperationRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  type: "DOMAIN_VERIFY",
  tenantId: "22222222-2222-4222-8222-222222222222",
  resourceType: "Domain",
  resourceId: "33333333-3333-4333-8333-333333333333",
  status: "Running",
  phase: null,
  createdBy: "44444444-4444-4444-8444-444444444444",
  createdByEmail: "actor@example.com",
  createdByDisplayName: "Actor",
  input: {},
  result: null,
  idempotencyKey: null,
  attempt: 1,
  maxAttempts: 5,
  nextAttemptAt: new Date("2026-08-31T12:00:00Z"),
  leaseOwner: "worker-a",
  leaseExpiresAt: new Date("2026-08-31T12:05:00Z"),
  heartbeatAt: new Date("2026-08-31T12:00:00Z"),
  errorCode: null,
  errorMessage: null,
  createdAt: new Date("2026-08-31T12:00:00Z"),
  startedAt: new Date("2026-08-31T12:00:00Z"),
  completedAt: null,
};

function repository(overrides: Partial<RepositoryLike> = {}) {
  return {
    failExhaustedOperations: vi.fn().mockResolvedValue([]),
    failStaleQueuedRestarts: vi.fn().mockResolvedValue([]),
    claimNext: vi.fn().mockResolvedValue(operation),
    appendEvent: vi.fn().mockResolvedValue(null),
    heartbeat: vi.fn().mockResolvedValue(operation),
    markSucceeded: vi.fn().mockResolvedValue({
      ...operation,
      status: "Succeeded",
      completedAt: new Date(),
    }),
    markFailed: vi.fn().mockResolvedValue({
      ...operation,
      status: "Failed",
      completedAt: new Date(),
    }),
    scheduleRetry: vi.fn().mockResolvedValue({
      ...operation,
      status: "Pending",
    }),
    ...overrides,
  } satisfies RepositoryLike;
}

describe("v0.2 OperationsWorkerService", () => {
  it("dispatches a claimed operation and commits success through lease ownership", async () => {
    expect(existsSync(fileURLToPath(implementationUrl))).toBe(true);
    const { OperationsWorkerService } = await loadWorkerModule();
    const repo = repository();
    const executor: Executor = {
      types: ["DOMAIN_VERIFY"],
      execute: vi.fn().mockResolvedValue({
        resourceId: operation.resourceId,
        result: { verified: true },
      }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });

    const result = await worker.processNext("worker-a", 300);

    expect(result?.status).toBe("Succeeded");
    expect(repo.markSucceeded).toHaveBeenCalledWith(
      operation.id,
      "worker-a",
      { verified: true },
      operation.resourceId,
      "Succeeded",
    );
  });

  it("schedules bounded retry for a retryable execution failure", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const repo = repository();
    const executor: Executor = {
      types: ["DOMAIN_VERIFY"],
      execute: vi.fn().mockRejectedValue({
        code: "PlatformUnavailable",
        message: "platform unavailable",
      }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });

    const result = await worker.processNext("worker-a", 300);

    expect(result?.status).toBe("Pending");
    expect(repo.scheduleRetry).toHaveBeenCalledWith(
      operation.id,
      "worker-a",
      expect.any(Date),
      "PlatformUnavailable",
      "platform unavailable",
    );
    expect(repo.markFailed).not.toHaveBeenCalled();
  });

  it.each(["DeploymentRuntimeBusy", "DeploymentLeaseActive", "DeploymentPersistenceContention"])("refunds the final deployment claim on %s", async (code) => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const claimed: OperationRecord = {
      ...operation, type: "APP_GROUP_DEPLOY", resourceType: "AppGroupDeployment",
      resourceId: operation.id, attempt: 5, maxAttempts: 5, leaseOwner: "claim-token", startedAt: new Date(),
    };
    const pending: OperationRecord = {
      ...claimed, status: "Pending", attempt: 4, leaseOwner: null,
      nextAttemptAt: new Date("2099-01-01T00:00:00Z"),
    };
    const repo = repository({
      claimNext: vi.fn().mockResolvedValue(claimed),
      scheduleRetry: vi.fn().mockResolvedValue(pending),
    });
    const executor: Executor = {
      types: ["APP_GROUP_DEPLOY"],
      execute: vi.fn().mockRejectedValue({ code, message: "contention", retryable: true }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });
    expect(await worker.processNext("worker-a", 300)).toEqual(pending);
    expect(repo.scheduleRetry).toHaveBeenCalledWith(claimed.id, "claim-token", expect.any(Date), code, "contention");
    expect(repo.markFailed).not.toHaveBeenCalled();
    expect(repo.appendEvent).toHaveBeenCalledWith(claimed.id, expect.objectContaining({
      event: "RetryScheduled",
      details: expect.objectContaining({ nextAttemptAt: pending.nextAttemptAt.toISOString() }) as unknown,
    }));
  });

  it.each(["SINGLE_APP_RESTART", "APP_GROUP_STOP"] as const)("refunds pre-mutation runtime contention on the final %s claim", async type => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const claimed: OperationRecord = { ...operation, type, resourceType: type.startsWith("SINGLE") ? "SingleApp" : "AppGroup",
      attempt: 1, maxAttempts: 1, startedAt: new Date(), leaseOwner: "unique-claim" };
    const pending: OperationRecord = { ...claimed, status: "Pending", attempt: 0, leaseOwner: null };
    const repo = repository({ claimNext: vi.fn().mockResolvedValue(claimed), scheduleRetry: vi.fn().mockResolvedValue(pending) });
    const worker = new OperationsWorkerService(repo, { resolve: () => ({ types: [type],
      execute: vi.fn().mockRejectedValue({ code: "RuntimeGroupBusy", message: "contention", retryable: true }) }) });
    expect(await worker.processNext("worker", 60)).toEqual(pending);
    expect(repo.scheduleRetry).toHaveBeenCalledOnce();
    expect(repo.markFailed).not.toHaveBeenCalled();
  });

  it("never refunds an uncertain restoration after a possible mutation", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const claimed: OperationRecord = { ...operation, type: "APP_GROUP_DEPLOY", resourceType: "AppGroupDeployment",
      resourceId: operation.id, status: "RollingBack", attempt: 2, maxAttempts: 2, startedAt: new Date() };
    const repo = repository({ claimNext: vi.fn().mockResolvedValue(claimed) });
    const worker = new OperationsWorkerService(repo, { resolve: () => ({ types: ["APP_GROUP_DEPLOY"],
      execute: vi.fn().mockRejectedValue({ code: "OrphanRestorationOutcomeUnknown", message: "unknown", retryable: false }) }) });
    expect((await worker.processNext("worker", 60))?.status).toBe("Failed");
    expect(repo.scheduleRetry).not.toHaveBeenCalled();
  });

  it("does not refund a protected recovery after its elapsed contention budget", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const claimed: OperationRecord = {
      ...operation, type: "APP_GROUP_DEPLOY", resourceType: "AppGroupDeployment",
      resourceId: operation.id, status: "RollingBack", attempt: 2, maxAttempts: 2,
      leaseOwner: "claim-token", input: { rollbackReconciliation: {
        protocol: "inspection-v1", requestedAt: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
      } },
    };
    const repo = repository({ claimNext: vi.fn().mockResolvedValue(claimed) });
    const executor: Executor = {
      types: ["APP_GROUP_DEPLOY"],
      execute: vi.fn().mockRejectedValue({ code: "DeploymentRuntimeBusy", message: "contention", retryable: true }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });
    expect((await worker.processNext("worker-a", 300))?.status).toBe("Failed");
    expect(repo.scheduleRetry).not.toHaveBeenCalled();
    expect(repo.markFailed).toHaveBeenCalledWith(claimed.id, "claim-token", "DeploymentRuntimeBusy", "contention");
  });

  it.each([
    { type: "DOMAIN_VERIFY" as const, code: "DeploymentRuntimeBusy", retryable: true },
    { type: "APP_GROUP_DEPLOY" as const, code: "DeploymentRuntimeBusy", retryable: false },
    { type: "APP_GROUP_DEPLOY" as const, code: "DeploymentRecoveryDeferred", retryable: true },
  ])("retains the ordinary final-attempt limit for $type / $code / retryable=$retryable", async ({ type, code, retryable }) => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const claimed: OperationRecord = {
      ...operation, type, resourceType: type === "APP_GROUP_DEPLOY" ? "AppGroupDeployment" : "Domain",
      resourceId: type === "APP_GROUP_DEPLOY" ? operation.id : operation.resourceId,
      attempt: 5, maxAttempts: 5,
    };
    const repo = repository({ claimNext: vi.fn().mockResolvedValue(claimed) });
    const executor: Executor = {
      types: [type], execute: vi.fn().mockRejectedValue({ code, message: "failure", retryable }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });
    expect((await worker.processNext("worker-a", 300))?.status).toBe("Failed");
    expect(repo.scheduleRetry).not.toHaveBeenCalled();
    expect(repo.markFailed).toHaveBeenCalledWith(claimed.id, "worker-a", code, "failure");
  });

  it("does not emit a false success when the lease was lost before commit", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const repo = repository({ markSucceeded: vi.fn().mockResolvedValue(null) });
    const executor: Executor = {
      types: ["DOMAIN_VERIFY"],
      execute: vi.fn().mockResolvedValue({ result: { verified: true } }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });

    await expect(worker.processNext("worker-a", 300)).resolves.toBeNull();

    expect(repo.appendEvent).not.toHaveBeenCalledWith(
      operation.id,
      expect.objectContaining({ event: "ExecutionSucceeded" }),
    );
    expect(repo.markFailed).not.toHaveBeenCalled();
  });

  it("does not emit retry/failure after a stale worker loses its lease", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const repo = repository({ scheduleRetry: vi.fn().mockResolvedValue(null) });
    const executor: Executor = {
      types: ["DOMAIN_VERIFY"],
      execute: vi.fn().mockRejectedValue({
        code: "PlatformUnavailable",
        message: "temporary failure",
      }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });

    await expect(worker.processNext("worker-a", 300)).resolves.toBeNull();
    expect(repo.appendEvent).not.toHaveBeenCalledWith(
      operation.id,
      expect.objectContaining({ event: "RetryScheduled" }),
    );
  });

  it("propagates persistence failure after side effects instead of misclassifying it as executor failure", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const dbFailure = new Error("database unavailable during terminal commit");
    const repo = repository({ markSucceeded: vi.fn().mockRejectedValue(dbFailure) });
    const executor: Executor = {
      types: ["DOMAIN_VERIFY"],
      execute: vi.fn().mockResolvedValue({ result: { verified: true } }),
    };
    const worker = new OperationsWorkerService(repo, { resolve: () => executor });

    await expect(worker.processNext("worker-a", 300)).rejects.toBe(dbFailure);
    expect(repo.markFailed).not.toHaveBeenCalled();
    expect(repo.scheduleRetry).not.toHaveBeenCalled();
  });

  it("terminalizes a restart which was never claimed within ten minutes (#365)", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const stale: OperationRecord = { ...operation, type: "SINGLE_APP_RESTART", status: "Failed",
      attempt: 0, errorCode: "RestartQueueTimeout", leaseOwner: null, completedAt: new Date() };
    const repo = repository({
      failStaleQueuedRestarts: vi.fn().mockResolvedValue([stale]),
      claimNext: vi.fn().mockResolvedValue(null),
    });
    const worker = new OperationsWorkerService(repo, { resolve: vi.fn(() => { throw new Error("Must not run stale restart"); }) });
    const result = await worker.processNext("worker-a", 300);
    expect(result?.errorCode).toBe("RestartQueueTimeout");
    expect(repo.appendEvent).toHaveBeenCalledWith(stale.id, expect.objectContaining({ event: "RestartQueueTimeout" }));
  });

  it("terminalizes exhausted expired work before claiming another Operation", async () => {
    const { OperationsWorkerService } = await loadWorkerModule();
    const exhausted: OperationRecord = {
      ...operation,
      status: "Failed",
      attempt: 5,
      maxAttempts: 5,
      leaseOwner: null,
      leaseExpiresAt: null,
      errorCode: "OperationAttemptsExhausted",
      errorMessage: "attempts exhausted",
      completedAt: new Date(),
    };
    const repo = repository({
      failExhaustedOperations: vi.fn().mockResolvedValue([exhausted]),
      claimNext: vi.fn().mockResolvedValue(null),
    });
    const worker = new OperationsWorkerService(repo, {
      resolve: vi.fn(() => {
        throw new Error("must not execute");
      }),
    });

    const result = await worker.processNext("worker-a", 300);

    expect(result?.status).toBe("Failed");
    expect(repo.appendEvent).toHaveBeenCalledWith(
      exhausted.id,
      expect.objectContaining({ event: "ExecutionAttemptsExhausted" }),
    );
  });
});
