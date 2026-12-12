import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { TenantsService } from "./tenants.service";

describe("TenantsService.getTenant", () => {
  it("returns a JSON-serializable tenant when quota contains bigint values", async () => {
    const tenant = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "sample-tenant",
      displayName: "Sample Tenant",
      description: null,
      status: "Active",
      contactEmail: "sample-admin@resourceportal.local",
      createdAt: new Date("2026-09-02T00:00:00.000Z"),
      updatedAt: new Date("2026-09-02T00:00:00.000Z"),
      billing: null,
      authPolicy: null,
      memberships: [],
      quota: {
        id: "22222222-2222-4222-8222-222222222222",
        tenantId: "11111111-1111-4111-8111-111111111111",
        cpu: new Prisma.Decimal("4"),
        memoryBytes: 4294967296n,
        gpu: 0,
        storageBytes: 10737418240n,
        maxSingleApps: 20,
        maxVolumes: 10,
        createdBy: "33333333-3333-4333-8333-333333333333",
        updatedBy: "33333333-3333-4333-8333-333333333333",
        createdAt: new Date("2026-09-02T00:00:00.000Z"),
        updatedAt: new Date("2026-09-02T00:00:00.000Z"),
      },
    };

    const prisma = {
      tenant: {
        findUnique: vi.fn().mockResolvedValue(tenant),
      },
    };
    const service = new TenantsService(prisma as never, { sendTenantInvitation: vi.fn() } as never);

    const result = await service.getTenant(tenant.id);

    expect(result.quota?.memoryBytes).toBe("4294967296");
    expect(result.quota?.storageBytes).toBe("10737418240");
    expect(() => JSON.stringify(result)).not.toThrow();
  });
});


describe("TenantsService invitation email delivery", () => {
  it("attempts SMTP delivery after the invitation transaction and returns delivery status with the fallback token", async () => {
    const expiresAt = new Date("2026-09-28T16:00:00.000Z");
    const created = {
      id: "44444444-4444-4444-8444-444444444444",
      tenantId: "11111111-1111-4111-8111-111111111111",
      email: "alice@example.com",
      tokenHash: "hash",
      roleIds: ["tenant-viewer"],
      expiresAt,
      lastSentAt: new Date(),
      createdBy: "33333333-3333-4333-8333-333333333333",
      createdAt: new Date(),
    };
    const tx = {
      tenantInvitation: {
        create: vi.fn().mockResolvedValue(created),
      },
      auditLogEntry: {
        create: vi.fn().mockResolvedValue({}),
      },
    };
    const prisma = {
      tenant: {
        findUnique: vi.fn().mockResolvedValue({
          id: created.tenantId,
          name: "Acme",
        }),
      },
      role: {
        findMany: vi.fn().mockResolvedValue([{ id: "tenant-viewer" }]),
      },
      tenantMembership: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      $transaction: vi.fn((callback: (value: typeof tx) => unknown) => Promise.resolve(callback(tx))),
    };
    const email = {
      sendTenantInvitation: vi.fn().mockResolvedValue({
        attempted: true,
        sent: true,
      }),
    };
    const service = new TenantsService(prisma as never, email as never);

    const result = await service.createInvitation(
      created.tenantId,
      { email: created.email, roleIds: created.roleIds },
      {
        id: created.createdBy,
        email: "admin@example.com",
        displayName: "Admin",
      } as never,
    );

    expect(email.sendTenantInvitation).toHaveBeenCalledTimes(1);
    const deliveryCall = email.sendTenantInvitation.mock.calls[0]?.[0] as {
      recipient?: string;
      tenantName?: string;
      token?: string;
      expiresAt?: Date;
    };
    expect(deliveryCall.recipient).toBe(created.email);
    expect(deliveryCall.tenantName).toBe("Acme");
    expect(typeof deliveryCall.token).toBe("string");
    expect(deliveryCall.expiresAt).toEqual(expiresAt);
    expect(result.emailDelivery).toEqual({ attempted: true, sent: true });
    expect(typeof result.token).toBe("string");
  });
});


describe("TenantsService tenant inventories", () => {
  it("keeps the regular tenant list membership-scoped", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const service = new TenantsService(
      { tenant: { findMany } } as never,
      { sendTenantInvitation: vi.fn() } as never,
    );

    await service.listTenants("user-1");
    const query = findMany.mock.calls[0]?.[0] as unknown as {
      where: {
        memberships: {
          some: { userId: string; status: string; OR: unknown[] };
        };
      };
    };
    expect(query).toMatchObject({
      where: { memberships: { some: { userId: "user-1", status: "Active" } } },
    });

    // The endpoint returns billing, auth policy and the membership roster.
    // An active but zero-permission membership must never satisfy this query.
    const auth = query.where.memberships.some;
    expect(auth.OR).toEqual([
      {
        roles: {
          some: {
            role: {
              id: { not: "sso-login" },
              permissionBindings: {
                some: { permissionId: { in: ["tenant.read", "*"] } },
              },
            },
          },
        },
      },
      {
        groupMemberships: {
          some: {
            group: {
              roles: {
                some: {
                  role: {
                    id: { not: "sso-login" },
                    permissionBindings: {
                      some: { permissionId: { in: ["tenant.read", "*"] } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    ]);
    expect(auth.OR).not.toContainEqual({ roles: { some: {} } });
    expect(auth.OR).not.toContainEqual({ groupMemberships: { some: {} } });
  });

  it("returns a sanitized global tenant inventory for Platform Admin", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const service = new TenantsService(
      { tenant: { findMany } } as never,
      { sendTenantInvitation: vi.fn() } as never,
    );

    await service.listPlatformTenants();
    expect(findMany).toHaveBeenCalledWith({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        displayName: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        quota: { select: { gpu: true } },
      },
    });
  });
});


describe("Platform Admin GPU quota cannot revoke active dedicated devices", () => {
  it("rejects a quota reduction below existing reservations under the global GPU lock", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      gpuAllocation: {
        findMany: vi.fn().mockResolvedValue([
          { gpuUuid: "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
          { gpuUuid: "GPU-bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee" },
        ]),
      },
      gpuDevice: { findMany: vi.fn().mockResolvedValue([]) },
      quota: { upsert: vi.fn() },
    };
    const prisma = {
      tenant: { findUnique: vi.fn().mockResolvedValue({ id: tenantId, name: "Research" }) },
      quota: { findUnique: vi.fn().mockResolvedValue({ tenantId, gpu: 2 }) },
      $transaction: vi.fn((callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const service = new TenantsService(prisma as never, { sendTenantInvitation: vi.fn() } as never);
    await expect(service.updateQuota(tenantId, { gpu: 1 }, {
      id: "admin", displayName: "Platform Admin",
    } as never)).rejects.toThrow("GpuQuotaBelowActiveAllocations");
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(tx.gpuAllocation.findMany).toHaveBeenCalledWith({
      where: { singleApp: { appGroup: { tenantId } } },
      select: { gpuUuid: true },
    });
    expect(tx.quota.upsert).not.toHaveBeenCalled();
  });
});

describe("Platform Admin CPU quota enforcement switch (#561)", () => {
  it("persists Unlimited CPU under the tenant quota lock and audits the previous mode", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const existing = {
      id: "quota-1", tenantId, cpu: 56, cpuUnlimited: false,
      memoryBytes: 64n * 1024n ** 3n, gpu: 0,
      storageBytes: 1024n * 1024n ** 3n, maxSingleApps: 100, maxVolumes: 100,
    };
    const updated = { ...existing, cpuUnlimited: true, createdAt: new Date(), updatedAt: new Date() };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ locked: true }]),
      gpuAllocation: { findMany: vi.fn().mockResolvedValue([]) },
      gpuDevice: { findMany: vi.fn().mockResolvedValue([]) },
      quota: { upsert: vi.fn().mockResolvedValue(updated) },
      auditLogEntry: { create: vi.fn().mockResolvedValue({}) },
    };
    const prisma = {
      tenant: { findUnique: vi.fn().mockResolvedValue({ id: tenantId, name: "Research" }) },
      quota: { findUnique: vi.fn().mockResolvedValue(existing) },
      $transaction: vi.fn((callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const service = new TenantsService(prisma as never, { sendTenantInvitation: vi.fn() } as never);

    await expect(service.updateQuota(tenantId, { cpuUnlimited: true }, {
      id: "admin", displayName: "Platform Admin",
    } as never)).resolves.toMatchObject({ cpu: "56", cpuUnlimited: true });

    expect(tx.$queryRaw).toHaveBeenCalledOnce();
    const update = (tx.quota.upsert.mock.calls[0][0] as {
      update: { cpuUnlimited?: boolean };
    }).update;
    expect(update.cpuUnlimited).toBe(true);
    const audit = (tx.auditLogEntry.create.mock.calls[0][0] as {
      data: { changes: {
        previousQuota: { cpu: string; cpuUnlimited: boolean };
        quota: { cpu: string; cpuUnlimited: boolean };
      } };
    }).data;
    expect(audit.changes.previousQuota).toMatchObject({ cpu: "56", cpuUnlimited: false });
    expect(audit.changes.quota).toMatchObject({ cpu: "56", cpuUnlimited: true });
  });

  it("does not overwrite the enforcement mode on an unrelated partial update", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const existing = {
      id: "quota-1", tenantId, cpu: 56, cpuUnlimited: true,
      memoryBytes: 64n * 1024n ** 3n, gpu: 0,
      storageBytes: 1024n * 1024n ** 3n, maxSingleApps: 100, maxVolumes: 100,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ locked: true }]),
      gpuAllocation: { findMany: vi.fn().mockResolvedValue([]) },
      gpuDevice: { findMany: vi.fn().mockResolvedValue([]) },
      quota: { upsert: vi.fn().mockResolvedValue({ ...existing, cpu: 60 }) },
      auditLogEntry: { create: vi.fn().mockResolvedValue({}) },
    };
    const prisma = {
      tenant: { findUnique: vi.fn().mockResolvedValue({ id: tenantId, name: "Research" }) },
      quota: { findUnique: vi.fn().mockResolvedValue(existing) },
      $transaction: vi.fn((callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const service = new TenantsService(prisma as never, { sendTenantInvitation: vi.fn() } as never);

    await service.updateQuota(tenantId, { cpu: 60 }, {
      id: "admin", displayName: "Platform Admin",
    } as never);

    const update = (tx.quota.upsert.mock.calls[0][0] as {
      update: { cpuUnlimited?: boolean };
    }).update;
    expect(update.cpuUnlimited).toBeUndefined();
  });

  it("keeps finite CPU enforcement when a quota is first created", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const created = {
      id: "quota-1", tenantId, cpu: 8, cpuUnlimited: false,
      memoryBytes: 16n * 1024n ** 3n, gpu: 0,
      storageBytes: 100n * 1024n ** 3n, maxSingleApps: 10, maxVolumes: 10,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ locked: true }]),
      gpuAllocation: { findMany: vi.fn().mockResolvedValue([]) },
      gpuDevice: { findMany: vi.fn().mockResolvedValue([]) },
      quota: { upsert: vi.fn().mockResolvedValue(created) },
      auditLogEntry: { create: vi.fn().mockResolvedValue({}) },
    };
    const prisma = {
      tenant: { findUnique: vi.fn().mockResolvedValue({ id: tenantId, name: "Research" }) },
      quota: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn((callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const service = new TenantsService(prisma as never, { sendTenantInvitation: vi.fn() } as never);

    await service.updateQuota(tenantId, {
      cpu: 8, memoryBytes: 16 * 1024 ** 3, gpu: 0,
      storageBytes: 100 * 1024 ** 3, maxSingleApps: 10, maxVolumes: 10,
    }, { id: "admin", displayName: "Platform Admin" } as never);

    const create = (tx.quota.upsert.mock.calls[0][0] as {
      create: { cpuUnlimited?: boolean };
    }).create;
    expect(create.cpuUnlimited).toBe(false);
  });
});
