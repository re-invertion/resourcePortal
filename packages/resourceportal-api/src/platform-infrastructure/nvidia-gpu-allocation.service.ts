import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "../auth/types";
import { PrismaService } from "../prisma/prisma.service";
import { type NvidiaGpuObservation } from "./nvidia-gpu-observation";

const GPU_UUID = /^GPU-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/**
 * Keep the legacy 1:1 projection consistent after a per-application claim is
 * added or removed. GpuAllocation rows are authoritative; the device is only
 * Free when no application has a live claim left.
 */
export async function reconcileGpuPrimary(
  tx: Prisma.TransactionClient,
  gpuUuid: string,
  preferredAppId?: string | null,
) {
  const allocations = await tx.gpuAllocation.findMany({
    where: { gpuUuid },
    orderBy: { allocatedAt: "asc" },
    select: { singleAppId: true, allocatedAt: true },
  });
  const primary = preferredAppId && allocations.some((row) => row.singleAppId === preferredAppId)
    ? preferredAppId
    : allocations[0]?.singleAppId ?? null;
  const primaryRow = primary
    ? allocations.find((row) => row.singleAppId === primary)
    : undefined;
  await tx.gpuDevice.update({
    where: { uuid: gpuUuid },
    data: {
      allocatedSingleAppId: primary,
      allocationState: primary ? "Allocated" : "Free",
      allocatedAt: primary ? primaryRow?.allocatedAt ?? new Date() : null,
    },
  });
  return primary;
}


/**
 * Reservation source of truth. GpuAllocation owns the per-application claims;
 * a transaction-wide advisory lock serializes quota validation and assignment
 * decisions between tenants. A device may be claimed by multiple SingleApps,
 * including apps from different tenants, and each claim consumes one unit of
 * the claiming tenant's GPU quota (distinct devices are counted once).
 *
 * OBSERVATION MUST NOT release an assigned device. Release requires positive
 * verification that no previous Swarm task or rollback snapshot still has
 * access to the device, and therefore is intentionally not exposed here as
 * a public tenant operation.
 */
@Injectable()
export class NvidiaGpuAllocationService {
  constructor(private readonly prisma: PrismaService) {}

  async listInventory() {
    const devices = await this.prisma.gpuDevice.findMany({
      orderBy: { uuid: "asc" },
      include: {
        remoteLocation: {
          select: { id: true, swarmNodeId: true, hostname: true, status: true, availability: true },
        },
        _count: { select: { allocations: true } },
      },
    });
    return devices.map((device) => {
      const runtimeReady = device.observedState === "Available" &&
        device.remoteLocation?.status === "Ready" &&
        device.remoteLocation?.availability === "Active" &&
        !!device.lastObservedAt && Date.now() - device.lastObservedAt.getTime() <= 120_000;
      return {
        uuid: device.uuid,
        vendor: device.vendor,
        model: device.model,
        pciBusId: device.pciBusId,
        memoryBytes: device.memoryBytes.toString(),
        memoryUsedBytes: device.memoryUsedBytes?.toString() ?? null,
        driverVersion: device.driverVersion,
        cudaVersion: device.cudaVersion,
        temperatureCelsius: device.temperatureCelsius,
        utilizationPercent: device.utilizationPercent,
        observedState: device.observedState,
        status: device.allocatedSingleAppId || device._count.allocations > 0 ? "Allocated"
          : runtimeReady ? "Available"
            : device.observedState === "Unsupported" ? "Unsupported" : "Unavailable",
        selectable: runtimeReady,
        allocatedSingleAppId: device.allocatedSingleAppId,
        allocationCount: device._count.allocations,
        allocationState: device.allocationState,
        allocatedAt: device.allocatedAt,
        lastObservedAt: device.lastObservedAt,
        node: device.remoteLocation,
      };
    });
  }

  async listForTenant(tenantId: string) {
    const quota = await this.prisma.quota.findUnique({ where: { tenantId }, select: { gpu: true } });
    if (!quota || quota.gpu < 1) return { enabled: false, quota: 0, devices: [] };
    const [inventory, owned] = await Promise.all([
      this.listInventory(),
      this.prisma.gpuAllocation.findMany({
        where: { singleApp: { appGroup: { tenantId } } },
        select: { gpuUuid: true },
      }),
    ]);
    const myDevices = new Set(owned.map((row) => row.gpuUuid));
    return {
      enabled: true,
      quota: quota.gpu,
      devices: inventory.map(({ allocatedSingleAppId, ...device }) => ({
        ...device,
        status: allocatedSingleAppId === null && (device.allocationCount ?? 0) === 0
          ? device.status : "Allocated",
        allocatedToThisTenant: myDevices.has(device.uuid),
      })),
    };
  }

  async reserve(tenantId: string, appGroupId: string, singleAppId: string, gpuUuid: string, actor?: AuthenticatedUser) {
    if (!GPU_UUID.test(gpuUuid)) throw new ConflictException("InvalidGpuUuid");
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      const app = await tx.singleApp.findUnique({
        where: { id: singleAppId },
        select: {
          id: true, pendingDeletion: true, gpu: true, desiredReplicas: true,
          appGroupId: true, appGroup: { select: { tenantId: true, status: true } },
        },
      });
      if (!app || app.appGroup.tenantId !== tenantId || app.appGroupId !== appGroupId || app.pendingDeletion || app.appGroup.status === "Deleting") {
        throw new NotFoundException("SingleAppNotFound");
      }
      if (app.desiredReplicas !== 1) {
        throw new ConflictException("DedicatedGpuRequiresOneReplica");
      }
      const quota = await tx.quota.findUnique({ where: { tenantId }, select: { gpu: true } });
      if (!quota || quota.gpu < 1) {
        throw new ForbiddenException("GpuAccessNotEnabled");
      }
      const device = await tx.gpuDevice.findUnique({
        where: { uuid: gpuUuid },
        select: { uuid: true, observedState: true, allocatedSingleAppId: true,
          allocationState: true, lastObservedAt: true, remoteLocation: { select: { status: true, availability: true } } },
      });
      if (!device) throw new NotFoundException("GpuNotFound");
      const appAllocations = await tx.gpuAllocation.findMany({
        where: { singleAppId: app.id },
        select: { gpuUuid: true },
      });
      const existingClaim = appAllocations.find((row) => row.gpuUuid === device.uuid);
      if (appAllocations.some((row) => row.gpuUuid !== device.uuid)) {
        // One SingleApp still exposes exactly one GPU; keep the previous claim
        // until its runtime and rollback paths are fully cleaned.
        throw new ConflictException("GpuReassignmentRequiresDetach");
      }
      if (existingClaim) {
        if (device.allocationState !== "Allocated") {
          throw new ConflictException("GpuReleaseInProgress");
        }
        // Repair legacy same-owner draft inconsistency atomically.
        if (app.gpu !== 1) {
          await tx.singleApp.update({ where: { id: app.id }, data: { gpu: 1 } });
          await tx.appGroup.update({
            where: { id: app.appGroupId },
            data: { hasPendingChanges: true, runtimeDraftRevision: { increment: 1 } },
          });
        }
        return { uuid: device.uuid, singleAppId: app.id, alreadyAllocated: true };
      }
      if (device.observedState !== "Available" ||
          device.remoteLocation?.status !== "Ready" ||
          device.remoteLocation.availability !== "Active" ||
          !device.lastObservedAt || Date.now() - device.lastObservedAt.getTime() > 120_000) {
        throw new ServiceUnavailableException("GpuRuntimeUnavailable");
      }
      // A tenant may share one physical device across its apps for a single
      // quota unit, but a distinct device always consumes quota.
      const tenantClaims = await tx.gpuAllocation.findMany({
        where: { singleApp: { appGroup: { tenantId } } },
        select: { gpuUuid: true },
      });
      const tenantDevices = new Set(tenantClaims.map((row) => row.gpuUuid));
      if (!tenantDevices.has(gpuUuid) && tenantDevices.size >= quota.gpu) {
        throw new ConflictException("GpuQuotaExceeded");
      }
      await tx.gpuAllocation.create({
        data: {
          gpuUuid: device.uuid,
          singleAppId: app.id,
          allocatedAt: new Date(),
        },
      });
      await reconcileGpuPrimary(tx, device.uuid, device.allocatedSingleAppId ?? app.id);
      await tx.singleApp.update({ where: { id: app.id }, data: { gpu: 1 } });
      await tx.appGroup.update({
        where: { id: app.appGroupId },
        data: { hasPendingChanges: true, runtimeDraftRevision: { increment: 1 } },
      });
      if (actor) {
        const tenant = await tx.tenant.findUniqueOrThrow({
          where: { id: tenantId }, select: { name: true },
        });
        await tx.auditLogEntry.create({
          data: {
            tenantId, tenantName: tenant.name, actor: actor.id, actorName: actor.displayName,
            action: 'singleapp.gpu.reserve', resourceType: 'SingleApp', resourceId: app.id,
            result: 'Success', correlationId: randomUUID(),
            changes: { gpuUuid: device.uuid, allocation: device.allocatedSingleAppId ? 'Shared' : 'Primary' },
          },
        });
      }
      return { uuid: device.uuid, singleAppId: app.id, alreadyAllocated: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /**
   * Observation is only ever called by a trusted Swarm-node inventory collector.
   * A transient failure is handled by markUnavailable, never deletion.
   */
  async observe(
    remoteLocationId: string,
    observation: NvidiaGpuObservation,
    runtimeReady: boolean,
  ) {
    if (!GPU_UUID.test(observation.uuid)) throw new ConflictException("InvalidGpuUuid");
    const state = runtimeReady ? "Available" : "Unavailable";
    const row = {
      remoteLocationId,
      model: observation.model,
      vendor: observation.vendor,
      pciBusId: observation.pciBusId,
      memoryBytes: BigInt(observation.memoryBytes),
      memoryUsedBytes: observation.memoryUsedBytes === null ? null : BigInt(observation.memoryUsedBytes),
      driverVersion: observation.driverVersion,
      temperatureCelsius: observation.temperatureCelsius,
      utilizationPercent: observation.utilizationPercent,
      observedState: state,
      lastObservedAt: new Date(),
    };
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      const existing = await tx.gpuDevice.findUnique({
        where: { uuid: observation.uuid },
        select: {
          remoteLocationId: true,
          allocatedSingleAppId: true,
          allocations: { take: 1, select: { singleAppId: true } },
        },
      });
      if ((existing?.allocatedSingleAppId || existing?.allocations.length) &&
          existing.remoteLocationId !== remoteLocationId) {
        // Identity moved unexpectedly: preserve the old reservation and
        // invalidate the GPU instead of silently moving an active workload.
        return tx.gpuDevice.update({
          where: { uuid: observation.uuid },
          data: { observedState: "Unavailable" },
        });
      }
      return tx.gpuDevice.upsert({
        where: { uuid: observation.uuid },
        create: { uuid: observation.uuid, ...row },
        update: row,
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async markNodeUnavailable(remoteLocationId: string) {
    return this.prisma.gpuDevice.updateMany({
      where: { remoteLocationId },
      data: { observedState: "Unavailable" },
    });
  }

  /**
   * Only the authenticated infrastructure Worker may call this after a
   * complete node-local and Swarm-wide no-GPU-workloads proof. The reservation
   * stays owned unless every DB and runtime fence is satisfied.
   */
  async adminReleaseStaleGpu(
    gpuUuid: string, verifiedNoWorkloads: boolean, actor: AuthenticatedUser,
  ) {
    if (!GPU_UUID.test(gpuUuid)) throw new ConflictException("InvalidGpuUuid");
    if (!verifiedNoWorkloads) throw new ConflictException("GpuRuntimeCleanupRequired");
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      const device = await tx.gpuDevice.findUnique({
        where: { uuid: gpuUuid },
        select: { allocatedSingleAppId: true, allocationState: true, observedState: true },
      });
      if (!device) throw new NotFoundException("GpuNotFound");
      const claims = await tx.gpuAllocation.findMany({
        where: { gpuUuid },
        select: { singleAppId: true },
      });
      const appIds = claims.length
        ? claims.map((claim) => claim.singleAppId)
        : device.allocatedSingleAppId ? [device.allocatedSingleAppId] : [];
      if (!appIds.length) return { released: false, uuid: gpuUuid };
      if (device.allocationState !== "Allocated" || device.observedState === "Available") {
        throw new ConflictException("GpuRecoveryStateChanged");
      }
      const apps = await tx.singleApp.findMany({
        where: { id: { in: appIds } },
        select: {
          id: true, gpu: true, runtimeState: true, appGroupId: true,
          appGroup: {
            select: {
              runtimeState: true, tenantId: true, status: true,
              tenant: { select: { name: true } },
            },
          },
        },
      });
      if (apps.length !== appIds.length || apps.some((app) =>
        app.runtimeState !== "Stopped" ||
        app.appGroup.runtimeState !== "Stopped" ||
        app.appGroup.status === "Deleting")) {
        throw new ConflictException("GpuStopOwnerBeforeRelease");
      }
      const active = await tx.appGroupDeployment.findFirst({
        where: {
          appGroupId: { in: apps.map((app) => app.appGroupId) },
          status: { in: ["Pending", "Deploying", "RollingBack"] },
        },
        select: { id: true },
      });
      if (active) throw new ConflictException("GpuDeploymentInProgress");
      // Successful historical snapshots are safe to retain: every GPU-backed
      // artifact apply, including rollback and worker recovery, verifies the
      // current per-app allocation before it reaches Docker.
      const claimed = await tx.gpuDevice.updateMany({
        where: {
          uuid: gpuUuid,
          allocationState: "Allocated",
          observedState: { not: "Available" },
        },
        data: {
          allocatedSingleAppId: null, allocationState: "Free", allocatedAt: null,
        },
      });
      if (claimed.count !== 1) throw new ConflictException("GpuRecoveryStateChanged");
      await tx.gpuAllocation.deleteMany({ where: { gpuUuid } });
      await tx.singleApp.updateMany({
        where: { id: { in: appIds } },
        data: { gpu: 0 },
      });
      await tx.appGroup.updateMany({
        where: { id: { in: apps.map((app) => app.appGroupId) } },
        data: { hasPendingChanges: true, runtimeDraftRevision: { increment: 1 } },
      });
      for (const app of apps) {
        await tx.auditLogEntry.create({
          data: {
            tenantId: app.appGroup.tenantId, tenantName: app.appGroup.tenant.name,
            actor: actor.id, actorName: actor.displayName,
            action: "gpu.admin.stale_release", resourceType: "SingleApp",
            resourceId: app.id, result: "Success", correlationId: randomUUID(),
            changes: { gpuUuid, reason: "VerifiedIdleAndUnavailable" },
          },
        });
      }
      return { released: true, uuid: gpuUuid, singleAppId: appIds[0], singleAppIds: appIds };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /**
   * The controller must never call this with client-supplied proof. A trusted
   * deployment reconciler must first verify removal of all containers using
   * the old UUID, including rollback targets. A stopped app is NOT cleanup.
   */
  async releaseAfterVerifiedCleanup(singleAppId: string, verifiedNoWorkloads: boolean) {
    if (!verifiedNoWorkloads) throw new ConflictException("GpuRuntimeCleanupRequired");
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      const claims = await tx.gpuAllocation.findMany({
        where: { singleAppId },
        select: { gpuUuid: true },
      });
      const gpuUuids = [...new Set(claims.map((claim) => claim.gpuUuid))];
      if (!gpuUuids.length) {
        const legacy = await tx.gpuDevice.findFirst({
          where: { allocatedSingleAppId: singleAppId },
          select: { uuid: true },
        });
        if (!legacy) return { released: false };
        gpuUuids.push(legacy.uuid);
      }
      await tx.gpuAllocation.deleteMany({ where: { singleAppId } });
      for (const gpuUuid of gpuUuids) {
        await reconcileGpuPrimary(tx, gpuUuid);
      }
      const app = await tx.singleApp.findUnique({
        where: { id: singleAppId }, select: { appGroupId: true },
      });
      if (app) {
        await tx.singleApp.update({ where: { id: singleAppId }, data: { gpu: 0 } });
        await tx.appGroup.update({
          where: { id: app.appGroupId },
          data: { hasPendingChanges: true, runtimeDraftRevision: { increment: 1 } },
        });
      }
      return { released: true, uuid: gpuUuids[0], uuids: gpuUuids };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}