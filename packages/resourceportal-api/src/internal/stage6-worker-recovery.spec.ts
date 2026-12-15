import { deploymentArtifactSha256 } from "./deployment-artifact";
import { liveDeploymentLeaseFixture } from "../../test/fixtures/deployment-execution-lease";
import {
  AppGroupDeployment,
  DeploymentPhase,
  DeploymentStatus,
} from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { DeploymentRecoveryService } from "./deployment-recovery.service";

function stackConfig(image = "registry.example.test/team/api:1") {
  return JSON.stringify({
    appGroup: {
      id: "app-group-1",
      tenantId: "tenant-1",
      name: "example",
      runtimeState: "Running",
      runtimeDraftRevision: 2,
    },
    singleApps: [
      {
        id: "single-app-1",
        name: "api",
        image,
        desiredReplicas: 2,
        runtimeState: "Running",
      },
    ],
  });
}

function deployment(
  overrides: Partial<AppGroupDeployment> = {},
): AppGroupDeployment {
  return {
    id: "deployment-2",
    appGroupId: "app-group-1",
    version: 2,
    status: DeploymentStatus.Deploying,
    phase: DeploymentPhase.ApplyingStack,
    stackConfig: stackConfig(),
    renderedStack: "services: {}",
    renderedStackSha256: null,
    renderedAt: new Date(),
    sourceDraftRevision: 2,
    rollbackTargetVersion: null,
    leaseOwner: "worker-b",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    heartbeatAt: new Date(),
    correlationId: "correlation-1",
    idempotencyKey: null,
    errorCode: null,
    errorMessage: null,
    createdBy: "user-1",
    createdAt: new Date(),
    startedAt: new Date(),
    completedAt: null,
    ...overrides,
  };
}

function recoveryService(
  prisma: object,
  worker: object = {},
  stackRollout: object = {},
  stackRuntime: object = {},
) {
  return Reflect.construct(DeploymentRecoveryService, [
    prisma,
    worker,
    stackRollout,
    stackRuntime,
  ]) as DeploymentRecoveryService;
}

describe("Stage 6 unified Worker deployment recovery", () => {
  it("reclaims an expired rollback only through its Operation-owned deployment id", async () => {
    const candidate = deployment({
      status: DeploymentStatus.RollingBack,
      phase: DeploymentPhase.RollingBack,
      rollbackTargetVersion: 1,
      leaseOwner: "worker-a",
      leaseExpiresAt: new Date(Date.now() - 60_000),
      heartbeatAt: new Date(Date.now() - 60_000),
      errorCode: "RolloutFailed",
      errorMessage: "rollout failed",
    });
    let claimedStatus: DeploymentStatus | undefined;
    const tx = {
      ...liveDeploymentLeaseFixture("worker-b"),
      appGroupDeployment: {
        findUnique: vi.fn(() => Promise.resolve(candidate)),
        updateMany: vi.fn((params: { data: { status?: DeploymentStatus } }) => {
          claimedStatus = params.data.status;
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: vi.fn(() =>
          Promise.resolve({
            ...candidate,
            status: claimedStatus ?? candidate.status,
            leaseOwner: "worker-b",
          }),
        ),
      },
      deploymentEvent: { create: vi.fn(() => Promise.resolve({})) },
    };
    const prisma = {
      $transaction: vi.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    const recovery = recoveryService(prisma);

    const claimed = await recovery.claimDeploymentById(candidate.id, {
      workerId: "worker-b",
      leaseSeconds: 60,
    });

    expect(claimed.status).toBe(DeploymentStatus.RollingBack);
    expect(claimedStatus).toBe(DeploymentStatus.RollingBack);
    expect(tx.appGroupDeployment.updateMany).toHaveBeenCalledTimes(1);
  });

  it("does not steal a deployment lease that is still live", async () => {
    const candidate = deployment({
      leaseOwner: "worker-a",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    const tx = {
      ...liveDeploymentLeaseFixture("worker-b"),
      appGroupDeployment: {
        findUnique: vi.fn(() => Promise.resolve(candidate)),
        updateMany: vi.fn(),
      },
      deploymentEvent: { create: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    const recovery = recoveryService(prisma);

    await expect(
      recovery.claimDeploymentById(candidate.id, {
        workerId: "worker-b",
        leaseSeconds: 60,
      }),
    ).rejects.toThrow("Deployment is leased by another worker");
    expect(tx.appGroupDeployment.updateMany).not.toHaveBeenCalled();
  });

  it("reads Swarm state and skips duplicate stack apply when runtime is already in sync", async () => {
    const current = deployment();
    const applyRenderedStack = vi.fn(() => Promise.resolve(current));
    const inspectStackServices = vi.fn(() =>
      Promise.resolve([
        {
          name: "rp_app_group_1_api",
          image: "registry.example.test/team/api:1@sha256:abc123",
          desiredReplicas: 2,
        },
      ]),
    );
    const prisma = {
      appGroupDeployment: {
        findUnique: vi.fn(() => Promise.resolve(current)),
      },
      deploymentEvent: {
        create: vi.fn(() => Promise.resolve({})),
      },
      $transaction: (fn: (tx: object) => Promise<unknown>) => fn({
        ...liveDeploymentLeaseFixture("worker-b"),
        deploymentEvent: { create: vi.fn().mockResolvedValue({}) },
      }),
    };
    const recovery = recoveryService(
      prisma,
      { applyRenderedStack },
      {},
      { inspectStackServices },
    );

    const reconciled = await recovery.reconcileClaimedDeployment(
      current.id,
      "worker-b",
    );

    expect(inspectStackServices).toHaveBeenCalledWith("rp_app_group_1");
    expect(applyRenderedStack).not.toHaveBeenCalled();
    expect(reconciled?.phase).toBe(DeploymentPhase.ApplyingStack);
  });

  it("defers recovery without applying when Swarm state cannot be read", async () => {
    const current = deployment();
    const applyRenderedStack = vi.fn(() => Promise.resolve(current));
    const inspectStackServices = vi.fn(() => Promise.resolve(null));
    let releasedLease:
      | { leaseOwner: string | null; heartbeatAt: Date | null }
      | undefined;
    const releaseLease = vi.fn(
      (params: {
        data: {
          leaseOwner: string | null;
          leaseExpiresAt: Date | null;
          heartbeatAt: Date | null;
        };
      }) => {
        releasedLease = {
          leaseOwner: params.data.leaseOwner,
          heartbeatAt: params.data.heartbeatAt,
        };
        return Promise.resolve({ count: 1 });
      },
    );
    const tx = {
      ...liveDeploymentLeaseFixture("worker-b"),
      appGroupDeployment: {
        updateMany: releaseLease,
      },
      deploymentEvent: {
        create: vi.fn(() => Promise.resolve({})),
      },
    };
    const prisma = {
      appGroupDeployment: {
        findUnique: vi.fn(() => Promise.resolve(current)),
      },
      $transaction: vi.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    const recovery = recoveryService(
      prisma,
      { applyRenderedStack },
      {},
      { inspectStackServices },
    );

    const reconciled = await recovery.reconcileClaimedDeployment(
      current.id,
      "worker-b",
    );

    expect(reconciled).toBeNull();
    expect(applyRenderedStack).not.toHaveBeenCalled();
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releasedLease).toEqual({
      leaseOwner: null,
      heartbeatAt: null,
    });
  });

  it("finishes an already-applied rollback without running docker stack deploy again", async () => {
    const failed = deployment({
      status: DeploymentStatus.RollingBack,
      phase: DeploymentPhase.RollingBack,
      rollbackTargetVersion: 1,
      errorCode: "RolloutFailed",
      errorMessage: "rollout failed",
    });
    const target = deployment({
      id: "deployment-1",
      version: 1,
      status: DeploymentStatus.Succeeded,
      phase: DeploymentPhase.Completed,
      renderedStack: "services: target",
      rollbackTargetVersion: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      completedAt: new Date(),
    });
    const applyStack = vi.fn(() =>
      Promise.resolve({
        command: "docker stack deploy",
        exitCode: 0,
        stdout: "",
        stderr: "",
      }),
    );
    const inspectStackServices = vi.fn(() =>
      Promise.resolve([
        {
          name: "rp_app_group_1_api",
          image: "registry.example.test/team/api:1",
          desiredReplicas: 2,
        },
      ]),
    );
    const waitForRollout = vi.fn(() =>
      Promise.resolve({
        success: true,
        message: "Rollout completed",
        details: "2/2 replicas",
      }),
    );
    const tx = {
      ...liveDeploymentLeaseFixture("worker-b"),
      singleApp: {
        updateMany: vi.fn(() => Promise.resolve({ count: 1 })),
      },
      appGroupDeployment: {
        update: vi.fn(() =>
          Promise.resolve({
            ...failed,
            status: DeploymentStatus.RolledBack,
            phase: DeploymentPhase.Completed,
            completedAt: new Date(),
            leaseOwner: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
          }),
        ),
      },
      appGroup: {
        update: vi.fn(() => Promise.resolve({})),
      },
      deploymentEvent: {
        create: vi.fn(() => Promise.resolve({})),
      },
    };
    const prisma = {
      appGroupDeployment: {
        findUnique: vi.fn(() => Promise.resolve(failed)),
        findFirst: vi.fn(() => Promise.resolve(target)),
      },
      deploymentEvent: {
        create: vi.fn(() => Promise.resolve({})),
      },
      $transaction: vi.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    const recovery = recoveryService(
      prisma,
      { applyDeploymentArtifactWithRegistryAuth: applyStack },
      { waitForRollout },
      { inspectStackServices },
    );

    const reconciled = await recovery.reconcileClaimedDeployment(
      failed.id,
      "worker-b",
    );

    expect(inspectStackServices).toHaveBeenCalledWith("rp_app_group_1");
    expect(applyStack).not.toHaveBeenCalled();
    expect(waitForRollout).toHaveBeenCalledTimes(1);
    expect(reconciled?.status).toBe(DeploymentStatus.RolledBack);
  });

  it("replays an incomplete rollback from the persisted target artifact and its digest", async () => {
    const failed = deployment({
      status: DeploymentStatus.RollingBack,
      phase: DeploymentPhase.RollingBack,
      rollbackTargetVersion: 1,
      errorCode: "RolloutFailed",
      errorMessage: "rollout failed",
    });
    const target = deployment({
      id: "deployment-1",
      version: 1,
      status: DeploymentStatus.Succeeded,
      phase: DeploymentPhase.Completed,
      renderedStack: "services: target\n",
      renderedStackSha256: "b".repeat(64),
      rollbackTargetVersion: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      completedAt: new Date(),
    });
    const artifact = {
      renderedStack: "services: target\n",
      sha256: "b".repeat(64),
    };
    const ensureDeploymentArtifact = vi.fn().mockResolvedValue(artifact);
    const renderStack = vi.fn(() => {
      throw new Error("rollback recovery must not re-render a persisted target");
    });
    const applyStack = vi.fn().mockResolvedValue({
      command: "docker stack deploy",
      exitCode: 0,
      stdout: "updated",
      stderr: "",
    });
    const inspectStackServices = vi.fn().mockResolvedValue([
      {
        name: "rp_app_group_1_api",
        image: "registry.example.test/team/api:2",
        runningReplicas: 1,
        desiredReplicas: 1,
      },
    ]);
    const waitForRollout = vi.fn().mockResolvedValue({
      success: true,
      message: "Rollout completed",
      details: "2/2 replicas",
    });
    const tx = {
      ...liveDeploymentLeaseFixture("worker-b"),
      appGroupDeployment: {
        update: vi.fn().mockResolvedValue({
          ...failed,
          status: DeploymentStatus.RolledBack,
          phase: DeploymentPhase.Completed,
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        }),
      },
      appGroup: { update: vi.fn().mockResolvedValue({}) },
      deploymentEvent: { create: vi.fn().mockResolvedValue({}) },
    };
    const prisma = {
      appGroupDeployment: {
        findUnique: vi.fn().mockResolvedValue(failed),
        findFirst: vi.fn().mockResolvedValue(target),
      },
      deploymentEvent: { create: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    const recovery = recoveryService(
      prisma,
      { ensureDeploymentArtifact, renderStack, applyDeploymentArtifactWithRegistryAuth: applyStack },
      { waitForRollout },
      { inspectStackServices },
    );

    const reconciled = await recovery.reconcileClaimedDeployment(
      failed.id,
      "worker-b",
    );

    expect(ensureDeploymentArtifact).toHaveBeenCalledWith(target.id, { deploymentId: failed.id, owner: failed.leaseOwner });
    expect(renderStack).not.toHaveBeenCalled();
    expect(applyStack).toHaveBeenCalledWith(target.stackConfig, {
      stackName: "rp_app_group_1",
      renderedStack: artifact.renderedStack,
      artifactSha256: artifact.sha256,
      appGroupId: "app-group-1",
      beforeApply: expect.any(Function) as unknown,
    });
    expect(reconciled?.status).toBe(DeploymentStatus.RolledBack);
  });

});

describe("#539 orphan rollback reconciliation", () => {
  function fixture(options: { census?: boolean; lock?: boolean; leaseLost?: boolean; historicalImage?: string; observedImage?: string; absent?: boolean; servicesAbsent?: boolean; sibling?: boolean; queued?: boolean; restore?: boolean; invalidArtifact?: boolean; owned?: boolean; stoppedGroup?: boolean; stoppedApp?: boolean; consent?: boolean; priorMutation?: boolean; busyAfterApply?: boolean; sourceStatus?: string; sourcePhase?: string; appliedEvent?: boolean } = {}) {
    const groupId = "app-group-1";
    const tenantId = "tenant-1";
    const targetConfig = JSON.stringify({
      appGroup: { id: groupId, tenantId, runtimeState: "Running" },
      singleApps: [{
        id: "single-app-1", name: "api", image: options.historicalImage ?? ("registry.example.test/api@sha256:" + "a".repeat(64)),
        desiredReplicas: 1, runtimeState: "Running", resources: { cpu: "0.1", memoryBytes: "33554432", gpu: 0 },
      }],
    });
    const image = options.historicalImage ?? ("registry.example.test/api@sha256:" + "a".repeat(64));
    const renderedStack = "services:\n  api:\n    image: " + image + "\n";
    const target = deployment({ renderedStack, renderedStackSha256: options.invalidArtifact ? "0".repeat(64) : deploymentArtifactSha256(renderedStack), id: "deployment-1", version: 1, status: DeploymentStatus.Succeeded, phase: DeploymentPhase.Completed, stackConfig: targetConfig });
    const failed = deployment({ status: DeploymentStatus.RollingBack, phase: DeploymentPhase.RollingBack, rollbackTargetVersion: options.absent ? null : 1, stackConfig: targetConfig });
    const input = {
      deploymentId: failed.id, appGroupId: groupId, correlationId: failed.correlationId, version: failed.version,
      rollbackReconciliation: { protocol: options.restore ? "restore-v2" : "inspection-v1", restoreHistoricalRuntimeIntent: options.consent === true, requestedAt: new Date().toISOString(), key: "recover-1", requestedBy: "actor-1", targetId: options.absent ? null : target.id, targetVersion: options.absent ? null : 1, mode: options.absent ? "runtime-absent" : "previous-version", sourceStatus: options.sourceStatus ?? "Deploying", sourcePhase: options.sourcePhase ?? "ApplyingStack" },
    };
    const operation = { id: failed.id, type: "APP_GROUP_DEPLOY", resourceType: "AppGroupDeployment", resourceId: failed.id, tenantId,
      status: "RollingBack", leaseOwner: failed.leaseOwner, leaseExpiresAt: failed.leaseExpiresAt, attempt: 2, input };
    const observed = [{ name: "rp_app_group_1_api", image: options.observedImage ?? ("registry.example.test/api@sha256:" + "a".repeat(64)), desiredReplicas: 1, runningReplicas: 1 }];
    const complete = { ...failed, status: options.absent ? DeploymentStatus.Failed : DeploymentStatus.RolledBack, phase: DeploymentPhase.Completed };
    const updateDeployment = vi.fn().mockResolvedValue(complete);
    const updateOperation = vi.fn().mockResolvedValue({});
    const audit = vi.fn().mockResolvedValue({});
    const census = vi.fn().mockResolvedValue(options.census === false ? { success: false, reason: "NodeNotReady" } : { success: true });
    const verifyOwnership = vi.fn().mockResolvedValue(true);
    let postApply = false;
    const tx = {
      $queryRaw: vi.fn((strings: TemplateStringsArray) => {
        const sql = strings.join(" ");
        if (sql.includes('AS "applied"')) return Promise.resolve([{ applied: options.appliedEvent === true }]);
        return Promise.resolve(sql.includes("clock_timestamp()")
          ? [{ now: new Date() }]
          : [{ locked: options.lock !== false && !(options.busyAfterApply && postApply) }]);
      }),
      operation: { findMany: vi.fn().mockResolvedValue(options.queued ? [{ id: "queued-runtime" }] : []), findFirst: vi.fn().mockResolvedValueOnce(operation).mockResolvedValue(options.leaseLost ? null : operation), update: updateOperation },
      appGroupDeployment: {
        findFirst: vi.fn((args: { where?: { id?: unknown } }) => Promise.resolve(
          typeof args.where?.id === "object" ? options.sibling ? failed : null : failed,
        )),
        findUniqueOrThrow: vi.fn().mockResolvedValue(failed),
        findUnique: vi.fn().mockResolvedValue(target),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: updateDeployment,
      },
      appGroup: { findFirst: vi.fn().mockResolvedValue({ id: groupId, name: "example", status: "Ready", runtimeState: options.stoppedGroup ? "Stopped" : "Running", currentDeploymentVersion: options.absent ? null : 1,
        tenant: { name: "fixture" }, singleApps: [{ id: "single-app-1", name: "api", runtimeState: options.stoppedApp ? "Stopped" : "Running", pendingDeletion: false }] }), update: vi.fn().mockResolvedValue({}) },
      deploymentEvent: { create: vi.fn().mockResolvedValue({}) },
      singleApp: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      operationEvent: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(options.priorMutation ? { id: "prior-event" } : null) },
      auditLogEntry: { create: audit },
    };
    const prisma = {
      $transaction: vi.fn((fn: (value: typeof tx) => Promise<unknown>) => fn(tx)),
      appGroupDeployment: { findFirst: vi.fn().mockResolvedValue(target) },
    };
    const apply = vi.fn(async (_snapshot: unknown, params: { beforeApply: () => Promise<void> }) => {
      await params.beforeApply();
      postApply = true;
      return { exitCode: 0 };
    });
    const inspectOwnedOrphanServices = vi.fn().mockResolvedValue(options.owned === false ? null : []);
    const removeOwnedOrphanServices = vi.fn(async (_stack: unknown, _names: unknown, guard: () => Promise<void>) => {
      if (options.owned === false) return false;
      await guard();
      return true;
    });
    const inspectStackServices = vi.fn().mockResolvedValue(observed);
    const verifyStackServicesAbsent = vi.fn().mockResolvedValue(options.servicesAbsent !== false);
    const recovery = recoveryService(prisma, { verifyRollbackArtifactOwnership: verifyOwnership, applyDeploymentArtifactWithRegistryAuth: apply },
      { verifyStackTaskCensus: census }, { inspectStackServices, verifyStackServicesAbsent, inspectOwnedOrphanServices, removeOwnedOrphanServices });
    return { recovery, operation: operation as unknown as import("../operations/operation.types").OperationRecord,
      updateDeployment, updateOperation, audit, census, apply, tx, inspectStackServices, verifyStackServicesAbsent, inspectOwnedOrphanServices, removeOwnedOrphanServices };
  }

  it("finalizes both records only after repeated census and ownership proof, never applies the stack", async () => {
    const f = fixture();
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).resolves.toMatchObject({ status: "RolledBack" });
    expect(f.census).toHaveBeenCalledTimes(3);
    expect(f.inspectStackServices).toHaveBeenCalledTimes(3);
    expect(f.inspectStackServices).toHaveBeenCalledWith("rp_app_group_1", { requireImmutableImage: true, deadline: expect.any(Number) as unknown });
    expect(f.updateDeployment).toHaveBeenCalledOnce();
    expect(f.updateOperation).toHaveBeenCalledOnce();
    expect(f.audit).toHaveBeenCalledOnce();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("classifies real inspection-only runtime contention as retryable", async () => {
    const f = fixture({ lock: false });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toMatchObject({
      code: "DeploymentRuntimeBusy", retryable: true,
    });
    expect(f.updateDeployment).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it.each([
    [{ historicalImage: "registry.example.test/api:stable", observedImage: "registry.example.test/api:stable@sha256:" + "b".repeat(64) }, "RollbackHistoricalImageDigestUnverified"],
    [{ historicalImage: "registry.example.test/api:stable" }, "RollbackHistoricalImageDigestUnverified"],
    [{ historicalImage: "registry.example.test/api:stable@sha256:" + "a".repeat(64),
       observedImage: "registry.example.test/api:stable@sha256:" + "b".repeat(64) }, "RollbackRuntimeImageOrReplicasMismatch"],
    [{ census: false }, "NodeNotReady"],
    [{ lock: false }, "DeploymentRuntimeBusy"],
    [{ leaseLost: true }, "RollbackReconciliationLeaseLost"],
  ] as const)("fails closed without terminal writes for %j", async (options, reason) => {
    const f = fixture(options);
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow(reason);
    expect(f.updateDeployment).not.toHaveBeenCalled();
    expect(f.updateOperation).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("reconciles a pre-apply GeneratingStack failure with mutable historical tags using the live immutable runtime digest", async () => {
    const f = fixture({
      historicalImage: "registry.example.test/api:stable",
      observedImage: "registry.example.test/api:stable@sha256:" + "b".repeat(64),
      sourcePhase: "GeneratingStack",
    });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).resolves.toMatchObject({ status: "RolledBack" });
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.updateOperation).toHaveBeenCalledOnce();
    expect(f.inspectStackServices).toHaveBeenCalledWith("rp_app_group_1", expect.objectContaining({ requireImmutableImage: true }));
  });

  it("refuses pre-apply mutable-tag reconciliation when ApplyingStack was already entered", async () => {
    const f = fixture({
      historicalImage: "registry.example.test/api:stable",
      observedImage: "registry.example.test/api:stable@sha256:" + "b".repeat(64),
      sourcePhase: "GeneratingStack",
      appliedEvent: true,
    });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("RollbackReservationBoundaryUnverified");
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.updateOperation).not.toHaveBeenCalled();
    expect(f.updateDeployment).not.toHaveBeenCalled();
  });

  it("keeps rejecting unpinned restoration even from a pre-apply failure", async () => {
    const f = fixture({
      historicalImage: "registry.example.test/api:stable",
      observedImage: "registry.example.test/api:stable@sha256:" + "b".repeat(64),
      sourcePhase: "GeneratingStack",
      restore: true,
    });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("RollbackHistoricalImageDigestUnverified");
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("closes a first-deployment orphan as Failed only after repeated absence proof", async () => {
    const f = fixture({ absent: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).resolves.toMatchObject({ status: "Failed" });
    expect(f.verifyStackServicesAbsent).toHaveBeenCalledTimes(4);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.updateOperation).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "Failed", errorCode: "OrphanRuntimeAbsentVerified" }) as unknown }));
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([{ absent: true, servicesAbsent: false }, { absent: true, census: false }, { absent: true, sibling: true }, { sibling: true }])(
    "retains active conservative state for missing absence proof or another active deployment: %j", async options => {
      const f = fixture(options);
      await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow();
      expect(f.updateOperation).not.toHaveBeenCalled();
      expect(f.updateDeployment).not.toHaveBeenCalled();
      expect(f.apply).not.toHaveBeenCalled();
    },
  );

  it("rejects a pending runtime operation rather than finalizing a stale census", async () => {
    const f = fixture({ queued: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("OrphanRuntimeOperationsNotDrained");
    expect(f.updateOperation).not.toHaveBeenCalled();
  });
  it("explicit restoration uses only the verified persisted artifact and then proves convergence", async () => {
    const f = fixture({ restore: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).resolves.toMatchObject({ status: "RolledBack" });
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.inspectOwnedOrphanServices).toHaveBeenCalledOnce();
    expect(f.census).toHaveBeenCalledTimes(3);
  });
  it("explicit first-deployment cleanup is scoped and still requires absence proof", async () => {
    const f = fixture({ restore: true, absent: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).resolves.toMatchObject({ status: "Failed" });
    expect(f.removeOwnedOrphanServices).toHaveBeenCalledOnce();
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([
    [{ restore: true, invalidArtifact: true }, "OrphanRestorationArtifactUnverified"],
    [{ restore: true, owned: false }, "OrphanRestorationServiceOwnershipUnverified"],
    [{ restore: true, absent: true, owned: false }, "OrphanRestorationServiceOwnershipUnverified"],
    [{ restore: true, absent: true, servicesAbsent: false }, "OrphanRestorationOutcomeUnknown"],
  ] as const)("does not terminalize without explicit restoration evidence: %j", async (options, code) => {
    const f = fixture(options);
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow(code);
    expect(f.updateDeployment).not.toHaveBeenCalled();
    expect(f.updateOperation).not.toHaveBeenCalled();
  });

  it.each([{ stoppedGroup: true }, { stoppedApp: true }])("refuses implicit historical running intent %j before mutation", async options => {
    const f = fixture({ restore: true, ...options });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("OrphanRuntimeIntentMismatch");
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.updateDeployment).not.toHaveBeenCalled();
  });
  it.each([{ stoppedGroup: true }, { stoppedApp: true }])("explicit intent consent commits historical runtime intent atomically %j", async options => {
    const f = fixture({ restore: true, consent: true, ...options });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).resolves.toMatchObject({ status: "RolledBack" });
    expect(f.tx.appGroup.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ runtimeState: "Running" }) as unknown }));
    expect(f.tx.singleApp.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { runtimeState: "Running" } }));
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it("inspection-only refuses finalization when historical running intent differs", async () => {
    const f = fixture({ stoppedGroup: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("OrphanRuntimeIntentMismatch");
    expect(f.updateOperation).not.toHaveBeenCalled();
  });
  it("does not refund post-apply contention and persists the mutation boundary", async () => {
    const f = fixture({ restore: true, busyAfterApply: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toMatchObject({ code: "OrphanRestorationOutcomeUnknown", retryable: false });
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.tx.operationEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ event: "OrphanRestorationMutationBoundary" }) as unknown }));
    expect(f.updateOperation).not.toHaveBeenCalled();
  });
  it("F02 waits for old tasks to settle after a single detached restore", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ restore: true });
      f.census.mockResolvedValueOnce({ success: false, reason: "PreviousOrNonRunningTask:old-task" })
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce({ success: false, reason: "TaskCountMismatch:rp_app_group_1_api" });
      const result = f.recovery.reconcileOrphanedRollback(f.operation, 60);
      const assertion = expect(result).resolves.toMatchObject({ status: "RolledBack" });
      await vi.advanceTimersByTimeAsync(3_000);
      await assertion;
      expect(f.apply).toHaveBeenCalledOnce();
      expect(f.census).toHaveBeenCalledTimes(6);
      expect(f.updateDeployment).toHaveBeenCalledOnce();
      expect(f.updateOperation).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("F02 bounds the wait and never replays a detached restore", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ restore: true });
      f.census.mockResolvedValue({ success: false, reason: "PreviousOrNonRunningTask:old-task" });
      const result = f.recovery.reconcileOrphanedRollback(f.operation, 4);
      const assertion = expect(result).rejects.toMatchObject({ code: "OrphanRestorationOutcomeUnknown", retryable: false });
      await vi.advanceTimersByTimeAsync(4_000);
      await assertion;
      expect(f.apply).toHaveBeenCalledOnce();
      expect(f.census).toHaveBeenCalledTimes(3);
      expect(f.updateDeployment).not.toHaveBeenCalled();
      expect(f.updateOperation).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("F02 rejects loss of lease during convergence without another census", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ restore: true });
      f.census.mockImplementationOnce(() => {
        setTimeout(() => f.tx.operation.findFirst.mockResolvedValue(null), 500);
        return Promise.resolve({ success: false, reason: "PreviousOrNonRunningTask:old-task" });
      });
      const result = f.recovery.reconcileOrphanedRollback(f.operation, 60);
      const assertion = expect(result).rejects.toMatchObject({ code: "RollbackReconciliationLeaseLost", retryable: false });
      await vi.advanceTimersByTimeAsync(2_000);
      await assertion;
      expect(f.apply).toHaveBeenCalledOnce();
      expect(f.census).toHaveBeenCalledOnce();
      expect(f.updateDeployment).not.toHaveBeenCalled();
      expect(f.updateOperation).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("F02 fails closed immediately for unavailable node evidence", async () => {
    const f = fixture({ restore: true });
    f.census.mockResolvedValueOnce({ success: false, reason: "NodeListUnavailable" });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toMatchObject({ code: "OrphanRestorationOutcomeUnknown", retryable: false });
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.census).toHaveBeenCalledOnce();
    expect(f.updateDeployment).not.toHaveBeenCalled();
    expect(f.updateOperation).not.toHaveBeenCalled();
  });

  it("F02 inspection-only does not wait or apply on a transient rollout", async () => {
    const f = fixture();
    f.census.mockResolvedValueOnce({ success: false, reason: "PreviousOrNonRunningTask:old-task" });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("PreviousOrNonRunningTask:old-task");
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.census).toHaveBeenCalledOnce();
    expect(f.updateDeployment).not.toHaveBeenCalled();
  });

  it("never replays a restoration request with a durable mutation boundary", async () => {
    const f = fixture({ restore: true, priorMutation: true });
    await expect(f.recovery.reconcileOrphanedRollback(f.operation, 60)).rejects.toThrow("OrphanRestorationOutcomeUnknown");
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.updateOperation).not.toHaveBeenCalled();
  });
});
