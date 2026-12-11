import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { createOrRequeueAppGroupDeleteOperation } from "./operations.repository";
import type { OperationRecord } from "./operation.types";

const tenantId = "22222222-2222-4222-8222-222222222222";
const appGroupId = "33333333-3333-4333-8333-333333333333";
const actorId = "44444444-4444-4444-8444-444444444444";

const baseOperation: OperationRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  type: "APP_GROUP_DELETE",
  tenantId,
  resourceType: "AppGroup",
  resourceId: appGroupId,
  status: "Pending",
  phase: null,
  createdBy: actorId,
  createdByEmail: "actor@example.com",
  createdByDisplayName: "Actor",
  input: { appGroupId },
  result: null,
  idempotencyKey: `app-group-delete:${appGroupId}`,
  attempt: 0,
  maxAttempts: 8,
  nextAttemptAt: new Date("2026-12-10T12:00:00Z"),
  leaseOwner: null,
  leaseExpiresAt: null,
  heartbeatAt: null,
  errorCode: null,
  errorMessage: null,
  createdAt: new Date("2026-12-10T12:00:00Z"),
  startedAt: null,
  completedAt: null,
};

const input = {
  type: "APP_GROUP_DELETE" as const,
  tenantId,
  resourceType: "AppGroup",
  resourceId: appGroupId,
  createdBy: actorId,
  createdByEmail: "actor@example.com",
  createdByDisplayName: "Actor",
  input: { appGroupId },
  idempotencyKey: `app-group-delete:${appGroupId}`,
  maxAttempts: 8,
};

function clientWith(responses: unknown[][]) {
  const queryRaw = vi.fn();
  for (const response of responses) {
    queryRaw.mockResolvedValueOnce(response);
  }
  return { $queryRaw: queryRaw, queryRaw } as unknown as Pick<
    Prisma.TransactionClient,
    "$queryRaw"
  > & { queryRaw: typeof queryRaw };
}

describe("createOrRequeueAppGroupDeleteOperation", () => {
  it("reuses an operation that is still active without resetting it", async () => {
    const client = clientWith([[{ ...baseOperation, status: "Running" }]]);

    await expect(
      createOrRequeueAppGroupDeleteOperation(client, input),
    ).resolves.toMatchObject({
      operation: { id: baseOperation.id, status: "Running" },
      queued: false,
      recovered: false,
    });
    expect(client.queryRaw).toHaveBeenCalledTimes(1);
  });

  it("revives a terminal Failed operation instead of reporting a dead success", async () => {
    const failed = {
      ...baseOperation,
      status: "Failed",
      attempt: 8,
      errorCode: "ConfigAttachment_configId_fkey",
      errorMessage: "P2003",
    } as OperationRecord;
    const requeued = { ...failed, status: "Pending", attempt: 0, errorCode: null };
    const client = clientWith([[failed], [requeued], []]);

    const result = await createOrRequeueAppGroupDeleteOperation(client, input);

    expect(result).toMatchObject({
      operation: { id: baseOperation.id, status: "Pending" },
      queued: true,
      recovered: true,
    });
    const updateSql = client.queryRaw.mock.calls[1][0] as Prisma.Sql;
    expect(updateSql.sql).toContain("UPDATE \"Operation\"");
    expect(updateSql.sql).toContain("\"status\" = 'Pending'");
    const eventSql = client.queryRaw.mock.calls[2][0] as Prisma.Sql;
    expect(eventSql.sql).toContain("OperationEvent");
  });

  it("revives a Succeeded operation when the App Group is still present", async () => {
    const succeeded = { ...baseOperation, status: "Succeeded" } as OperationRecord;
    const requeued = { ...succeeded, status: "Pending" };
    const client = clientWith([[succeeded], [requeued], []]);

    await expect(
      createOrRequeueAppGroupDeleteOperation(client, input),
    ).resolves.toMatchObject({ queued: true, recovered: true });
    expect(client.queryRaw).toHaveBeenCalledTimes(3);
  });

  it("allows a different operator to recover the same group deletion", async () => {
    const failed = { ...baseOperation, status: "Failed" } as OperationRecord;
    const requeued = { ...failed, status: "Pending" };
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([failed])
      .mockResolvedValueOnce([requeued])
      .mockResolvedValueOnce([]);
    const client = { $queryRaw: queryRaw } as unknown as Pick<
      Prisma.TransactionClient,
      "$queryRaw"
    >;

    await expect(
      createOrRequeueAppGroupDeleteOperation(client, {
        ...input,
        createdBy: "55555555-5555-4555-8555-555555555555",
      }),
    ).resolves.toMatchObject({ queued: true, recovered: true });
  });

  it("rejects when another request recovered the operation concurrently", async () => {
    const failed = { ...baseOperation, status: "Failed" } as OperationRecord;
    const client = clientWith([[failed], [], []]);

    await expect(
      createOrRequeueAppGroupDeleteOperation(client, input),
    ).rejects.toThrow(/already being recovered/);
  });
});
