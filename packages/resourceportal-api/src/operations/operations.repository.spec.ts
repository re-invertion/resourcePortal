import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { PrismaService } from "../prisma/prisma.service";

const implementationUrl = new URL("./operations.repository.ts", import.meta.url);
const modulePath = `./${["operations", "repository"].join(".")}`;

type OperationRow = {
  id: string;
  type: string;
  tenantId: string | null;
  resourceType: string;
  resourceId: string | null;
  status: string;
  phase: string | null;
  createdBy: string;
  createdByEmail: string;
  createdByDisplayName: string;
  input: unknown;
  result: unknown;
  idempotencyKey: string | null;
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  heartbeatAt: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
};

type CreateInput = {
  type: string;
  tenantId: string | null;
  resourceType: string;
  resourceId: string | null;
  createdBy: string;
  createdByEmail: string;
  createdByDisplayName: string;
  input: unknown;
  idempotencyKey?: string;
};

type RepositoryLike = {
  createOperation: (input: CreateInput) => Promise<OperationRow>;
  failExhaustedOperations: () => Promise<OperationRow[]>;
  claimNext: (workerId: string, leaseSeconds: number) => Promise<OperationRow | null>;
  scheduleRetry: (operationId: string, workerId: string, nextAttemptAt: Date, errorCode: string, errorMessage: string) => Promise<OperationRow | null>;
};

type RepositoryModule = {
  OperationsRepository: new (prisma: PrismaService) => RepositoryLike;
};

async function loadRepositoryModule() {
  const imported = (await import(modulePath)) as unknown;
  return imported as RepositoryModule;
}

const operationRow: OperationRow = {
  id: "11111111-1111-4111-8111-111111111111",
  type: "DOMAIN_VERIFY",
  tenantId: "22222222-2222-4222-8222-222222222222",
  resourceType: "Domain",
  resourceId: "33333333-3333-4333-8333-333333333333",
  status: "Pending",
  phase: null,
  createdBy: "44444444-4444-4444-8444-444444444444",
  createdByEmail: "actor@example.com",
  createdByDisplayName: "Actor",
  input: {},
  result: null,
  idempotencyKey: null,
  attempt: 0,
  maxAttempts: 5,
  nextAttemptAt: new Date("2026-08-31T12:00:00Z"),
  leaseOwner: null,
  leaseExpiresAt: null,
  heartbeatAt: null,
  errorCode: null,
  errorMessage: null,
  createdAt: new Date("2026-08-31T12:00:00Z"),
  startedAt: null,
  completedAt: null,
};

describe("Stage 16 OperationsRepository", () => {
  it("returns the idempotent existing operation when create resolves the same key", async () => {
    expect(existsSync(fileURLToPath(implementationUrl))).toBe(true);
    const { OperationsRepository } = await loadRepositoryModule();

    const queryRaw = vi.fn().mockResolvedValue([operationRow]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
    const repository = new OperationsRepository(prisma);

    const result = await repository.createOperation({
      type: "DOMAIN_VERIFY",
      tenantId: operationRow.tenantId,
      resourceType: "Domain",
      resourceId: operationRow.resourceId,
      createdBy: operationRow.createdBy,
      createdByEmail: operationRow.createdByEmail,
      createdByDisplayName: operationRow.createdByDisplayName,
      input: {},
      idempotencyKey: "same-request",
    });

    expect(result.id).toBe(operationRow.id);
    expect(result.status).toBe("Pending");
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("re-reads the existing operation when a concurrent idempotent insert loses the conflict race", async () => {
    expect(existsSync(fileURLToPath(implementationUrl))).toBe(true);
    const { OperationsRepository } = await loadRepositoryModule();

    const concurrentWinner: OperationRow = {
      ...operationRow,
      idempotencyKey: "same-request",
    };
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([concurrentWinner]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
    const repository = new OperationsRepository(prisma);

    const result = await repository.createOperation({
      type: "DOMAIN_VERIFY",
      tenantId: operationRow.tenantId,
      resourceType: "Domain",
      resourceId: operationRow.resourceId,
      createdBy: operationRow.createdBy,
      createdByEmail: operationRow.createdByEmail,
      createdByDisplayName: operationRow.createdByDisplayName,
      input: {},
      idempotencyKey: "same-request",
    });

    expect(result.id).toBe(concurrentWinner.id);
    expect(result.idempotencyKey).toBe("same-request");
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("claims only an eligible queued operation and returns its Running state", async () => {
    expect(existsSync(fileURLToPath(implementationUrl))).toBe(true);
    const { OperationsRepository } = await loadRepositoryModule();

    const claimed: OperationRow = {
      ...operationRow,
      status: "Running",
      attempt: 1,
      leaseOwner: "worker-a",
      leaseExpiresAt: new Date("2026-08-31T12:05:00Z"),
      heartbeatAt: new Date("2026-08-31T12:00:00Z"),
      startedAt: new Date("2026-08-31T12:00:00Z"),
    };
    const queryRaw = vi.fn().mockResolvedValue([claimed]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
    const repository = new OperationsRepository(prisma);

    const result = await repository.claimNext("worker-a", 300);

    expect(result?.status).toBe("Running");
    expect(result?.attempt).toBe(1);
    expect(result?.leaseOwner).toBe("worker-a");
  });
  it("terminalizes expired work that has exhausted maxAttempts", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const exhausted: OperationRow = {
      ...operationRow,
      status: "Failed",
      attempt: 5,
      maxAttempts: 5,
      errorCode: "OperationAttemptsExhausted",
      errorMessage: "attempts exhausted",
      completedAt: new Date(),
    };
    const queryRaw = vi.fn().mockResolvedValue([exhausted]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService);

    const result = await repository.failExhaustedOperations();

    expect(result).toEqual([exhausted]);
    const sql = queryRaw.mock.calls[0][0] as { strings?: readonly string[] };
    const text = sql.strings?.join(" ") ?? "";
    expect(text).toContain('"attempt" >= "maxAttempts"');
    expect(text).toContain("OperationAttemptsExhausted");
  });

  it("expires never-claimed restarts based on their latest enqueue, not immutable creation (#365)", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService) as RepositoryLike & {
      failStaleQueuedRestarts: () => Promise<OperationRow[]>;
    };
    await repository.failStaleQueuedRestarts();
    const sql = queryRaw.mock.calls[0][0] as { strings?: readonly string[] };
    const text = sql.strings?.join(" ") ?? "";
    expect(text).toContain(`"nextAttemptAt" <= NOW() - INTERVAL '10 minutes'`);
    expect(text).not.toContain(`"createdAt" <= NOW() - INTERVAL '10 minutes'`);
    expect(text).toContain('"attempt" = 0');
    expect(text).toContain(`"status" = 'Pending'`);
  });

  it("atomically releases only the matching deployment lease when scheduling a transient retry", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const pending: OperationRow = {
      ...operationRow,
      type: "APP_GROUP_DEPLOY",
      resourceType: "AppGroupDeployment",
      resourceId: operationRow.id,
      status: "Pending",
      attempt: 0,
      errorCode: "DeploymentRuntimeBusy",
      leaseOwner: null,
      leaseExpiresAt: null,
    };
    const queryRaw = vi.fn().mockResolvedValue([pending]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService);
    const result = await repository.scheduleRetry(
      operationRow.id, "worker-token", new Date("2026-08-31T12:01:00Z"),
      "DeploymentRuntimeBusy", "runtime mutation is busy",
    );
    expect(result).toEqual(pending);
    const sql = (queryRaw.mock.calls[0][0] as { strings?: readonly string[] }).strings?.join(" ") ?? "";
    expect(sql).toContain("WITH locked_operation AS MATERIALIZED");
    expect(sql).toContain("current_operation AS MATERIALIZED");
    expect(sql).toContain("clock_timestamp() AS checked_at");
    expect(sql).toContain('UPDATE "AppGroupDeployment" deployment');
    expect(sql).toContain('current."resourceId" = deployment.id');
    expect(sql).toContain('deployment.id = current."resourceId"');
    expect(sql).toContain('deployment."leaseOwner" = current."leaseOwner"');
    expect(sql).toContain("EXISTS (SELECT 1 FROM released_deployment)");
    expect(sql).toContain('GREATEST(operation."attempt" - 1, 0)');
    expect(sql).toContain("DeploymentRuntimeBusy");
    expect(sql).toContain("DeploymentLeaseActive");
    expect(sql).toContain('state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" > current.checked_at');
    expect(sql).toContain("current.checked_at + INTERVAL '5 minutes'");
  });

  it("allows retry after an exact active deployment has relinquished its lease", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService);
    await repository.scheduleRetry(operationRow.id, "worker-token", new Date(),
      "DeploymentRecoveryDeferred", "inspection unavailable");
    const sql = (queryRaw.mock.calls[0][0] as { strings?: readonly string[] }).strings?.join(" ") ?? "";
    expect(sql).toContain('current."resourceId" = current."id"');
    expect(sql).toContain("state.status IN ('Deploying','RollingBack')");
    expect(sql).toContain('state."leaseOwner" IS NULL');
    expect(sql).toContain('state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" <= current.checked_at');
    expect(sql).toContain('state."leaseOwner" <> current."leaseOwner"');
  });

  it("defers deployment claims and exhaustion while another live mirrored lease exists", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService);
    await repository.claimNext("worker-a", 300);
    let sql = (queryRaw.mock.calls[0][0] as { strings?: readonly string[] }).strings?.join(" ") ?? "";
    expect(sql).toContain('FROM "AppGroupDeployment" deployment');
    expect(sql).toContain('deployment.id = operation."resourceId"');
    expect(sql).toContain('deployment."leaseExpiresAt" > NOW()');
    expect(sql).toContain("NOT EXISTS");

    const exhaustedQuery = vi.fn().mockResolvedValue([]);
    const exhaustedRepository = new OperationsRepository({ $queryRaw: exhaustedQuery } as unknown as PrismaService);
    await exhaustedRepository.failExhaustedOperations();
    sql = (exhaustedQuery.mock.calls[0][0] as { strings?: readonly string[] }).strings?.join(" ") ?? "";
    expect(sql).toContain('FROM "AppGroupDeployment" deployment');
    expect(sql).toContain('deployment."leaseOwner" IS NOT NULL');
    expect(sql).toContain("NOT EXISTS");
  });

  it("terminalizes the pre-apply mirrored deployment atomically with a failed Operation", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const queryRaw = vi.fn().mockResolvedValue([{ ...operationRow, status: "Failed" }]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService) as RepositoryLike & {
      markFailed: (operationId: string, workerId: string, errorCode: string, errorMessage: string) => Promise<OperationRow | null>;
    };

    await repository.markFailed(operationRow.id, "worker-token", "P2028", "transaction expired");

    const sql = (queryRaw.mock.calls[0][0] as { strings?: readonly string[] }).strings?.join(" ") ?? "";
    expect(sql).toContain('FOR UPDATE OF deployment');
    expect(sql).toContain('current."deploymentPhase" IN (\'Validating\',\'PreparingArtifacts\',\'GeneratingStack\')');
    expect(sql).toContain('current."deploymentLeaseOwner" = current."leaseOwner"');
    expect(sql).toContain('UPDATE "AppGroupDeployment" deployment');
    expect(sql).toContain('INSERT INTO "DeploymentEvent" ("id", "deploymentId", "phase", "level", "message")');
    expect(sql).toContain('SELECT gen_random_uuid(), failed_deployment.id');
    expect(sql).toContain("clock_timestamp() AS checked_at");
  });

  it("fails exhausted pre-apply deployment mirrors with their events and never clears uncertain apply leases", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService);

    await repository.failExhaustedOperations();

    const sql = (queryRaw.mock.calls[0][0] as { strings?: readonly string[] }).strings?.join(" ") ?? "";
    expect(sql).toContain("WITH exhausted AS MATERIALIZED");
    expect(sql).toContain("failed_deployment AS (");
    expect(sql).toContain('deployment.phase IN (\'Validating\',\'PreparingArtifacts\',\'GeneratingStack\')');
    expect(sql).toContain('INSERT INTO "DeploymentEvent" ("id", "deploymentId", "phase", "level", "message")');
    expect(sql).toContain('SELECT gen_random_uuid(), failed_deployment.id');
    expect(sql).toContain("deployment.status IN ('Deploying','RollingBack')");
  });

  it("claim query refuses work whose execution-attempt budget is exhausted", async () => {
    const { OperationsRepository } = await loadRepositoryModule();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repository = new OperationsRepository({ $queryRaw: queryRaw } as unknown as PrismaService);

    await repository.claimNext("worker-a", 300);

    const sql = queryRaw.mock.calls[0][0] as { strings?: readonly string[] };
    expect(sql.strings?.join(" ")).toContain('operation."attempt" < operation."maxAttempts"');
  });

});
