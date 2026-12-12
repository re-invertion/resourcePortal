import { describe, expect, it, vi } from "vitest";
import { validateSync } from "class-validator";
import { AppGroupsService } from "./app-groups.service";
import { CreateSingleAppDto } from "./dto/create-single-app.dto";
import { UpdateSingleAppDto } from "./dto/update-single-app.dto";

// DTO validation also applies to direct create/update calls, not just YAML imports.
describe("tenant CPU allocation", () => {
  for (const Dto of [CreateSingleAppDto, UpdateSingleAppDto]) {
    it(`${Dto.name} rejects zero and sub-minimum CPU allocation`, () => {
      for (const cpu of [0, -0.1, 0.001]) {
        const dto = Object.assign(new Dto(), {
          name: "web", image: "nginx:latest", cpu, memoryBytes: 134217728,
        });
        expect(validateSync(dto).some((err) => err.property === "cpu")).toBe(true);
      }
      const dto = Object.assign(new Dto(), {
        name: "web", image: "nginx:latest", cpu: 0.01, memoryBytes: 134217728,
      });
      expect(validateSync(dto).filter((err) => err.property === "cpu")).toEqual([]);
    });
  }
});

describe("SingleApp create/update/scale CPU quota enforcement switch (#561)", () => {
  type Check = (
    tenantId: string,
    next: { cpu: number; memoryBytes: number; gpu: number; desiredReplicas: number },
  ) => Promise<void>;

  function quotaCheck(
    quota: Record<string, unknown>,
    existing: Array<Record<string, unknown>> = [],
  ) {
    const prisma = {
      quota: { findUnique: vi.fn().mockResolvedValue(quota) },
      singleApp: { findMany: vi.fn().mockResolvedValue(existing) },
      gpuAllocation: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const service = new AppGroupsService(
      prisma as never, undefined as never, undefined as never,
      undefined as never, undefined as never,
    );
    return (service as unknown as { assertQuotaAllowsSingleAppChange: Check })
      .assertQuotaAllowsSingleAppChange.bind(service);
  }

  const baseQuota = {
    cpu: 56, cpuUnlimited: false, memoryBytes: 8n * 1024n ** 3n, gpu: 0,
    storageBytes: 100n * 1024n ** 3n, maxSingleApps: 10, maxVolumes: 10,
  };
  const allocation = [{ cpu: 55.99, memoryBytes: 1, gpu: 0, desiredReplicas: 1 }];

  it("rejects the 55.99 + 2 vCPU KiCad reproduction while enforcement is enabled", async () => {
    const check = quotaCheck(baseQuota, allocation);
    await expect(check("tenant-1", {
      cpu: 2, memoryBytes: 1024 ** 3, gpu: 0, desiredReplicas: 1,
    })).rejects.toMatchObject({
      response: {
        violations: [{ resource: "cpu", limit: 56, requested: 57.99 }],
      },
    });
  });

  it("allows the same CPU request when enforcement is disabled", async () => {
    const check = quotaCheck({ ...baseQuota, cpuUnlimited: true }, allocation);
    await expect(check("tenant-1", {
      cpu: 2, memoryBytes: 1024 ** 3, gpu: 0, desiredReplicas: 1,
    })).resolves.toBeUndefined();
  });

  it("still rejects memory, GPU and application-count growth when CPU is Unlimited", async () => {
    const check = quotaCheck({ ...baseQuota, cpuUnlimited: true }, allocation);
    await expect(check("tenant-1", {
      cpu: 2, memoryBytes: 8 * 1024 ** 3, gpu: 0, desiredReplicas: 1,
    })).rejects.toMatchObject({ response: { violations: [{ resource: "memory" }] } });
    await expect(check("tenant-1", {
      cpu: 2, memoryBytes: 1, gpu: 1, desiredReplicas: 1,
    })).rejects.toMatchObject({ response: { violations: [{ resource: "gpu" }] } });

    const countCheck = quotaCheck({ ...baseQuota, cpuUnlimited: true }, Array.from(
      { length: 10 },
      () => ({ cpu: 1, memoryBytes: 0, gpu: 0, desiredReplicas: 1 }),
    ));
    await expect(countCheck("tenant-1", {
      cpu: 2, memoryBytes: 100, gpu: 0, desiredReplicas: 1,
    })).rejects.toMatchObject({ response: { violations: [{ resource: "maxSingleApps" }] } });
  });
});
