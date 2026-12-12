import { describe, expect, it } from "vitest";
import { NvidiaGpuAllocationService } from "./nvidia-gpu-allocation.service";

const GPU = "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const GPU2 = "GPU-bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
const tenantA = "00000000-0000-4000-8000-000000000001";
const tenantB = "00000000-0000-4000-8000-000000000002";
const appA = "00000000-0000-4000-8000-000000000011";
const appB = "00000000-0000-4000-8000-000000000012";
const appC = "00000000-0000-4000-8000-000000000013";

type Claim = { gpuUuid: string; singleAppId: string; allocatedAt: Date };

function fakeDatabase() {
  const apps = new Map([
    [appA, { id: appA, appGroupId: "group-a", pendingDeletion: false, gpu: 0, desiredReplicas: 1, appGroup: { tenantId: tenantA, status: "Active" } }],
    [appB, { id: appB, appGroupId: "group-b", pendingDeletion: false, gpu: 0, desiredReplicas: 1, appGroup: { tenantId: tenantB, status: "Active" } }],
    [appC, { id: appC, appGroupId: "group-c", pendingDeletion: false, gpu: 0, desiredReplicas: 1, appGroup: { tenantId: tenantA, status: "Active" } }],
  ]);
  const devices = new Map([
    [GPU, { uuid: GPU, allocatedSingleAppId: null as string | null, observedState: "Available", allocationState: "Free", allocatedAt: null as Date | null, lastObservedAt: new Date(),
      remoteLocation: { status: "Ready", availability: "Active" } }],
    [GPU2, { uuid: GPU2, allocatedSingleAppId: null as string | null, observedState: "Available", allocationState: "Free", allocatedAt: null as Date | null, lastObservedAt: new Date(),
      remoteLocation: { status: "Ready", availability: "Active" } }],
  ]);
  const quotas = new Map([[tenantA, { gpu: 1 }], [tenantB, { gpu: 1 }]]);
  const auditWrites: Array<Record<string, unknown>> = [];
  const claims = new Map<string, Claim>();
  const claimKey = (gpuUuid: string, singleAppId: string) => gpuUuid + ":" + singleAppId;
  const tenantOf = (singleAppId: string) => apps.get(singleAppId)?.appGroup.tenantId;

  const gpuAllocation = {
    findUnique: ({ where }: { where: { gpuUuid_singleAppId: { gpuUuid: string; singleAppId: string } } }) =>
      claims.get(claimKey(where.gpuUuid_singleAppId.gpuUuid, where.gpuUuid_singleAppId.singleAppId)) ?? null,
    findMany: ({ where }: {
      where?: {
        singleAppId?: string;
        gpuUuid?: string;
        singleApp?: { appGroup?: { tenantId?: string } };
      };
    } = {}) => {
      let rows = [...claims.values()];
      if (where?.gpuUuid) rows = rows.filter((row) => row.gpuUuid === where.gpuUuid);
      if (where?.singleAppId) rows = rows.filter((row) => row.singleAppId === where.singleAppId);
      const tenantId = where?.singleApp?.appGroup?.tenantId;
      if (tenantId) rows = rows.filter((row) => tenantOf(row.singleAppId) === tenantId);
      return rows.sort((a, b) => a.allocatedAt.getTime() - b.allocatedAt.getTime());
    },
    create: ({ data }: { data: Claim }) => {
      const row = { ...data };
      claims.set(claimKey(row.gpuUuid, row.singleAppId), row);
      return row;
    },
    deleteMany: ({ where }: {
      where?: { singleAppId?: string; gpuUuid?: string };
    } = {}) => {
      let count = 0;
      for (const [key, row] of claims) {
        if (where?.gpuUuid && row.gpuUuid !== where.gpuUuid) continue;
        if (where?.singleAppId && row.singleAppId !== where.singleAppId) continue;
        claims.delete(key);
        count += 1;
      }
      return { count };
    },
  };

  const tx = {
    tenant: { findUniqueOrThrow: ({ where }: { where: { id: string } }) => ({ name: where.id }) },
    auditLogEntry: { create: ({ data }: { data: Record<string, unknown> }) => {
      auditWrites.push(data); return Promise.resolve(data);
    } },
    $queryRaw: () => Promise.resolve([]),
    singleApp: {
      findUnique: ({ where }: { where: { id: string } }) => apps.get(where.id) ?? null,
      update: ({ where, data }: { where: { id: string }; data: { gpu: number } }) =>
        Object.assign(apps.get(where.id)!, data),
    },
    appGroup: { update: () => Promise.resolve({}) },
    quota: {
      findUnique: ({ where }: { where: { tenantId: string } }) => quotas.get(where.tenantId) ?? null,
    },
    gpuAllocation,
    gpuDevice: {
      findUnique: ({ where }: { where: { uuid?: string; allocatedSingleAppId?: string } }) => {
        const found = where.uuid
          ? devices.get(where.uuid)
          : [...devices.values()].find((d) => d.allocatedSingleAppId === where.allocatedSingleAppId);
        return found ? { ...found, remoteLocation: { ...found.remoteLocation } } : null;
      },
      findFirst: ({ where }: { where: { allocatedSingleAppId: string } }) =>
        [...devices.values()].find((d) => d.allocatedSingleAppId === where.allocatedSingleAppId) ?? null,
      update: ({ where, data }: { where: { uuid: string }; data: Record<string, unknown> }) =>
        Object.assign(devices.get(where.uuid)!, data),
      findMany: () => [...devices.values()].map((device) => ({
        ...device,
        vendor: "NVIDIA",
        model: "L4",
        pciBusId: "0000:01:00.0",
        memoryBytes: 24n * 1024n * 1024n * 1024n,
        memoryUsedBytes: null,
        driverVersion: "550.54",
        cudaVersion: "12.4",
        temperatureCelsius: 40,
        utilizationPercent: 1,
        _count: { allocations: [...claims.values()].filter((claim) => claim.gpuUuid === device.uuid).length },
      })),
    },
  };
  let tail = Promise.resolve();
  const prisma = {
    $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => {
      const prior = tail;
      let unlock!: () => void;
      tail = new Promise<void>((resolve) => { unlock = resolve; });
      await prior;
      try { return await fn(tx); } finally { unlock(); }
    },
    gpuDevice: tx.gpuDevice,
    gpuAllocation,
    quota: tx.quota,
  };
  return { service: new NvidiaGpuAllocationService(prisma as never), devices, apps, quotas, auditWrites, claims };
}

describe("shared NVIDIA GPU allocation transactions", () => {
  it("allows two tenants to claim one card concurrently and keeps one primary projection", async () => {
    const { service, claims, devices } = fakeDatabase();
    await expect(Promise.all([
      service.reserve(tenantA, "group-a", appA, GPU),
      service.reserve(tenantB, "group-b", appB, GPU),
    ])).resolves.toEqual([
      { uuid: GPU, singleAppId: appA, alreadyAllocated: false },
      { uuid: GPU, singleAppId: appB, alreadyAllocated: false },
    ]);
    expect(claims.size).toBe(2);
    const primary = devices.get(GPU)!.allocatedSingleAppId;
    expect([appA, appB]).toContain(primary);
    expect(devices.get(GPU)!.allocationState).toBe("Allocated");
  });

  it("shares one device across applications in the same tenant without charging extra quota", async () => {
    const { service, claims, devices } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    await expect(service.reserve(tenantA, "group-c", appC, GPU))
      .resolves.toMatchObject({ alreadyAllocated: false });
    expect(claims.size).toBe(2);
    expect(devices.get(GPU)!.allocatedSingleAppId).toBe(appA);
  });

  it("still counts distinct devices against the tenant quota", async () => {
    const { service } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    await expect(service.reserve(tenantA, "group-c", appC, GPU2))
      .rejects.toThrow("QuotaExceeded");
    await expect(service.reserve(tenantA, "group-c", appC, GPU))
      .resolves.toMatchObject({ alreadyAllocated: false });
  });

  it("is idempotent for an existing claim and rejects silent reassignment", async () => {
    const { service } = fakeDatabase();
    expect(await service.reserve(tenantA, "group-a", appA, GPU)).toMatchObject({ alreadyAllocated: false });
    expect(await service.reserve(tenantA, "group-a", appA, GPU)).toMatchObject({ alreadyAllocated: true });
    await expect(service.reserve(tenantA, "group-a", appA, GPU2))
      .rejects.toThrow("GpuReassignmentRequiresDetach");
  });

  it("restores gpu=1 when a previously allocated same-owner draft became inconsistent", async () => {
    const { service, apps } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    apps.get(appA)!.gpu = 0;
    expect(await service.reserve(tenantA, "group-a", appA, GPU)).toMatchObject({ alreadyAllocated: true });
    expect(apps.get(appA)!.gpu).toBe(1);
  });

  it("audits the primary claim and shared claims distinctly", async () => {
    const { service, auditWrites } = fakeDatabase();
    const actor = { id: "actor-id", displayName: "Actor" };
    await service.reserve(tenantA, "group-a", appA, GPU, actor);
    await service.reserve(tenantB, "group-b", appB, GPU, actor);
    expect(auditWrites.map((entry) => entry.changes)).toEqual([
      { gpuUuid: GPU, allocation: "Primary" },
      { gpuUuid: GPU, allocation: "Shared" },
    ]);
  });

  it("enforces one replica and rejects claims outside the tenant quota", async () => {
    const { service, apps, quotas } = fakeDatabase();
    apps.get(appA)!.desiredReplicas = 2;
    await expect(service.reserve(tenantA, "group-a", appA, GPU))
      .rejects.toThrow("DedicatedGpuRequiresOneReplica");
    apps.get(appA)!.desiredReplicas = 1;
    quotas.set(tenantA, { gpu: 0 });
    await expect(service.reserve(tenantA, "group-a", appA, GPU))
      .rejects.toThrow("GpuAccessNotEnabled");
  });

  it("blocks new shares when the card becomes unavailable but keeps existing claims", async () => {
    const { service, devices } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    devices.get(GPU)!.observedState = "Unavailable";
    expect(await service.reserve(tenantA, "group-a", appA, GPU)).toMatchObject({ alreadyAllocated: true });
    await expect(service.reserve(tenantB, "group-b", appB, GPU))
      .rejects.toThrow("GpuRuntimeUnavailable");
    const listed = await service.listForTenant(tenantB);
    expect(listed.devices.find((device) => device.uuid === GPU)).toMatchObject({
      status: "Allocated", selectable: false,
    });
  });

  it("releases only the requested share and promotes the next owner", async () => {
    const { service, claims, devices } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    await service.reserve(tenantB, "group-b", appB, GPU);
    expect(await service.releaseAfterVerifiedCleanup(appA, true)).toMatchObject({ released: true });
    expect(claims.size).toBe(1);
    expect(devices.get(GPU)!.allocatedSingleAppId).toBe(appB);
    expect(devices.get(GPU)!.allocationState).toBe("Allocated");
    expect(await service.releaseAfterVerifiedCleanup(appB, true)).toMatchObject({ released: true });
    expect(devices.get(GPU)!.allocatedSingleAppId).toBeNull();
    expect(devices.get(GPU)!.allocationState).toBe("Free");
  });

  it("never releases a claim without verified runtime cleanup", async () => {
    const { service, claims } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    await expect(service.releaseAfterVerifiedCleanup(appA, false)).rejects.toThrow("GpuRuntimeCleanupRequired");
    expect(claims.size).toBe(1);
  });

  it("lists shared devices for a tenant and global inventory with an allocation count", async () => {
    const { service } = fakeDatabase();
    await service.reserve(tenantA, "group-a", appA, GPU);
    await service.reserve(tenantB, "group-b", appB, GPU);
    const tenantBDevices = await service.listForTenant(tenantB);
    expect(tenantBDevices.devices.find((device) => device.uuid === GPU)).toMatchObject({
      status: "Allocated", allocatedToThisTenant: true, selectable: true,
    });
    const inventory = await service.listInventory();
    expect(inventory.find((device) => device.uuid === GPU)).toMatchObject({
      allocationCount: 2,
    });
  });
});
