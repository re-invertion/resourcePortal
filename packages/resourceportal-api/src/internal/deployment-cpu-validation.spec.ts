import { describe, expect, it, vi } from "vitest";
import { DeploymentExecutionService } from "./deployment-execution.service";

describe("deployment CPU safety (#252)", () => {
  it.each(["0", "-1", "0.001", "129", "not-a-number"])(
    "rejects CPU allocation %s in a persisted worker snapshot even with no quota",
    async (cpu) => {
      const prisma = {
        appGroup: { findUnique: vi.fn().mockResolvedValue({
          status: "Ready", tenant: { status: "Active", quota: null },
        }) },
      };
      const service = new DeploymentExecutionService(
        prisma as never,
        undefined as never, undefined as never, undefined as never,
        undefined as never, undefined as never, undefined as never,
        undefined as never, undefined as never, undefined as never,
      );
      const validate = service as unknown as {
        validateDeploymentSnapshot: (deployment: { appGroupId: string; stackConfig: string }) => Promise<unknown>;
      };
      const stackConfig = JSON.stringify({
        appGroup: { id: "group-1", tenantId: "tenant-1", runtimeState: "Running" },
        singleApps: [{
          id: "app-1", name: "unbounded", image: "nginx",
          desiredReplicas: 1, runtimeState: "Running",
          resources: { cpu, memoryBytes: "134217728", gpu: 0 },
        }],
      });
      await expect(validate.validateDeploymentSnapshot({
        appGroupId: "group-1", stackConfig,
      })).resolves.toMatchObject({
        success: false, errorCode: "InvalidCpuAllocation",
      });
    },
  );
});

describe("deployment aggregate CPU quota switch (#561)", () => {
  const snapshot = {
    appGroup: { id: "group-1", tenantId: "tenant-1", runtimeState: "Running" },
    singleApps: [{
      id: "app-1", name: "web", image: "nginx",
      desiredReplicas: 1, runtimeState: "Running",
      resources: { cpu: 2, memoryBytes: "134217728", gpu: 0 },
      volumes: [],
    }],
  };
  const quota = {
    cpu: 1, cpuUnlimited: false, memoryBytes: 1073741824n, gpu: 0,
    storageBytes: 1073741824n, maxSingleApps: 10, maxVolumes: 10,
  };

  function validate(quotaValue: typeof quota) {
    const service = new DeploymentExecutionService(
      {} as never,
      undefined as never, undefined as never, undefined as never,
      undefined as never, undefined as never, undefined as never,
      undefined as never, undefined as never, undefined as never,
    );
    return (service as unknown as {
      validateQuota: (candidate: typeof snapshot, limits: typeof quota) => unknown;
    }).validateQuota(snapshot, quotaValue);
  }

  it("rejects CPU above the finite aggregate limit", () => {
    expect(validate(quota)).toMatchObject({ success: false, errorCode: "QuotaExceeded", message: "CPU quota exceeded" });
  });

  it("allows CPU above the finite limit when enforcement is disabled while memory still rejects", () => {
    expect(validate({ ...quota, cpuUnlimited: true })).toBeNull();
    expect(validate({
      ...quota, cpuUnlimited: true,
      memoryBytes: 100n,
    })).toMatchObject({ success: false, errorCode: "QuotaExceeded", message: "Memory quota exceeded" });
  });
});
