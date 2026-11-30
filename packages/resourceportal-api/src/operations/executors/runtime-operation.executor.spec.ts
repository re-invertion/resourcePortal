import { describe, expect, it, vi } from "vitest";
import { RuntimeState } from "@prisma/client";
import { RuntimeOperationExecutor } from "./runtime-operation.executor";
import type { PrismaService } from "../../prisma/prisma.service";
import type { StackRuntimeService } from "../../internal/stack-runtime.service";
import type { OperationRecord } from "../operation.types";

const appGroupId = "11111111-1111-4111-8111-111111111111";
const singleAppId = "22222222-2222-4222-8222-222222222222";
const operation = { id: "33333333-3333-4333-8333-333333333333", tenantId: "44444444-4444-4444-8444-444444444444",
  type: "SINGLE_APP_RESTART", resourceType: "SingleApp", resourceId: singleAppId, status: "Running",
  leaseOwner: "fixture-worker:unique", attempt: 1, input: { appGroupId, singleAppId } } as OperationRecord;

function fixture(stackConfig: string | null, draftReplicas = 1, options: { locked?: boolean; active?: boolean; expired?: boolean } = {}) {
  const findUnique = vi.fn().mockResolvedValue({
    id: appGroupId,
    runtimeState: RuntimeState.Running,
    currentDeploymentVersion: 1,
    singleApps: [{ id: singleAppId, name: "test", runtimeState: RuntimeState.Running, pendingDeletion: false, desiredReplicas: draftReplicas }],
  });
  const findFirst = vi.fn((args: { where?: { status?: unknown } }) => Promise.resolve(
    typeof args.where?.status === "object" ? options.active ? { id: "active-deployment" } : null :
    stackConfig === null ? null : { stackConfig },
  ));
  const restartServices = vi.fn().mockResolvedValue([{ command: "docker service update", exitCode: 0, stderr: "", stdout: "" }]);
  const scaleServices = vi.fn().mockResolvedValue([{ command: "docker service scale", exitCode: 0, stderr: "", stdout: "" }]);
  const tx = {
    $queryRaw: vi.fn((sql: TemplateStringsArray) => Promise.resolve(sql.join(" ").includes("clock_timestamp()")
      ? [{ now: new Date() }] : [{ locked: options.locked !== false }])),
    appGroup: { findUnique, findFirst: vi.fn().mockResolvedValue({ id: appGroupId, currentDeploymentVersion: 1 }) },
    appGroupDeployment: { findFirst },
    operation: { findFirst: vi.fn().mockResolvedValue({ leaseExpiresAt: new Date(Date.now() + (options.expired ? -1000 : 60000)) }) },
  };
  const prisma = { ...tx, $transaction: (fn: (value: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as PrismaService;
  const runtime = { restartServices, scaleServices } as unknown as StackRuntimeService;
  return { executor: new RuntimeOperationExecutor(prisma, runtime), restartServices, scaleServices, tx };
}

describe("SingleApp restart outcome (#365)", () => {
  it("never reports successful restart when there is no deployed Swarm service", async () => {
    const { executor, restartServices } = fixture(null);
    await expect(executor.execute(operation)).rejects.toMatchObject({ code: "RestartServiceUnavailable", retryable: false });
    expect(restartServices).not.toHaveBeenCalled();
  });
  it("returns unknown instead of failed when a force restart timed out after submission", async () => {
    const { executor, restartServices } = fixture(JSON.stringify({ singleApps: [{ id: singleAppId, name: "test" }] }));
    restartServices.mockResolvedValue([{ command: "docker service update", exitCode: 124, stdout: "", stderr: "timed out" }]);
    await expect(executor.execute(operation)).rejects.toMatchObject({ code: "RestartOutcomeUnknown", retryable: false });
  });

  it("does not report success when the app was stopped after being queued", async () => {
    const { executor, restartServices } = fixture(JSON.stringify({ singleApps: [{ id: singleAppId, name: "test" }] }));
    const prisma = (executor as unknown as { prisma: { appGroup: { findUnique: (args: unknown) => Promise<unknown> } } }).prisma;
    const existing = await prisma.appGroup.findUnique({ where: { id: appGroupId } }) as Record<string, unknown>;
    vi.spyOn(prisma.appGroup, "findUnique").mockResolvedValue({ ...existing, runtimeState: RuntimeState.Stopped });
    await expect(executor.execute(operation)).rejects.toMatchObject({ code: "RestartPreconditionChanged", retryable: false });
    expect(restartServices).not.toHaveBeenCalled();
  });

  it("requests a converged service update and reports the committed restart", async () => {
    const { executor, restartServices } = fixture(JSON.stringify({ singleApps: [{ id: singleAppId, name: "test" }] }));
    await expect(executor.execute(operation)).resolves.toMatchObject({ result: { restartedServices: 1 } });
    expect(restartServices).toHaveBeenCalledWith([{ stackName: "rp_11111111_1111_4111_8111_111111111111", serviceName: "test" }], true, expect.any(Function));
  });
});


describe("Runtime start reservation consistency (#373 P1)", () => {
  const deployed = JSON.stringify({ singleApps: [{ id: singleAppId, name: "test", desiredReplicas: 1 }] });

  it("starts SingleApp using deployed replicas, not undeployed draft growth", async () => {
    const { executor, scaleServices } = fixture(deployed, 10);
    await expect(executor.execute({ ...operation, type: "SINGLE_APP_START" })).resolves.toMatchObject({ result: { replicas: 1 } });
    expect(scaleServices).toHaveBeenCalledWith([expect.objectContaining({
      singleAppId, replicas: 1,
    })], expect.any(Function));
  });

  it("starts AppGroup using the succeeded snapshot even if draft is scaled to zero", async () => {
    const { executor, scaleServices } = fixture(deployed, 0);
    await expect(executor.execute({ ...operation, type: "APP_GROUP_START", resourceType: "AppGroup", resourceId: appGroupId, input: { appGroupId } })).resolves.toMatchObject({ result: { scaledServices: 1 } });
    expect(scaleServices).toHaveBeenCalledWith([expect.objectContaining({
      singleAppId, replicas: 1,
    })], expect.any(Function));
  });

  it("fails closed on missing deployed replica count instead of applying a draft", async () => {
    const { executor, scaleServices } = fixture(JSON.stringify({ singleApps: [{ id: singleAppId, name: "test" }] }), 10);
    await expect(executor.execute({ ...operation, type: "SINGLE_APP_START" })).rejects.toMatchObject({
        code: "DeploymentSnapshotInvalid", retryable: false,
      });
    expect(scaleServices).not.toHaveBeenCalled();
  });
});

describe("SEC-09 queued runtime execution fence", () => {
  const snapshot = JSON.stringify({ singleApps: [{ id: singleAppId, name: "test", desiredReplicas: 1 }] });
  it.each([
    [{ locked: false }, "RuntimeGroupBusy"],
    [{ active: true }, "RuntimeDeploymentActive"],
    [{ expired: true }, "RuntimeLeaseLost"],
  ] as const)("fails closed before mutation: %j", async (options, code) => {
    const { executor, restartServices, scaleServices } = fixture(snapshot, 1, options);
    await expect(executor.execute(operation)).rejects.toMatchObject({ code });
    expect(restartServices).not.toHaveBeenCalled();
    expect(scaleServices).not.toHaveBeenCalled();
  });
  it("rechecks live authority immediately before a runtime mutation", async () => {
    const f = fixture(snapshot);
    f.restartServices.mockImplementationOnce(async (_targets: unknown, _wait: unknown, guard: () => Promise<void>) => {
      f.tx.operation.findFirst.mockResolvedValueOnce({ leaseExpiresAt: new Date(0) });
      await guard();
      throw new Error("mutation must never be reached");
    });
    await expect(f.executor.execute(operation)).rejects.toMatchObject({ code: "RuntimeLeaseLost" });
  });
});
