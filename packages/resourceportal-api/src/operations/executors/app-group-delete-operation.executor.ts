import { Injectable } from "@nestjs/common";
import { StackRuntimeService } from "../../internal/stack-runtime.service";
import { PrismaService } from "../../prisma/prisma.service";
import { reconcileGpuPrimary } from "../../platform-infrastructure/nvidia-gpu-allocation.service";
import type { OperationExecutor } from "../operation-executor";
import type { OperationRecord, OperationType } from "../operation.types";

@Injectable()
export class AppGroupDeleteOperationExecutor implements OperationExecutor {
  readonly types = ["APP_GROUP_DELETE"] as const satisfies readonly OperationType[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: StackRuntimeService,
  ) {}

  async execute(operation: OperationRecord) {
    const tenantId = operation.tenantId;
    const appGroupId = operation.resourceId;
    if (!tenantId || !appGroupId) {
      throw this.error(
        "OperationInputInvalid",
        "App Group deletion requires tenantId and resourceId",
        false,
      );
    }

    const appGroup = await this.prisma.appGroup.findFirst({
      where: { id: appGroupId, tenantId },
      select: { id: true, status: true, name: true },
    });

    if (!appGroup) {
      return {
        resourceId: appGroupId,
        result: { deleted: true, alreadyApplied: true },
      };
    }

    if (appGroup.status !== "Deleting") {
      throw this.error(
        "AppGroupNotDeleting",
        `App Group ${appGroup.name} is not marked for deletion`,
        false,
      );
    }

    const cleanup = await this.runtime.removeAppGroupRuntime(appGroupId);
    if (!cleanup.success) {
      throw this.error(
        "AppGroupRuntimeCleanupFailed",
        cleanup.error ?? "App Group runtime cleanup failed",
        true,
      );
    }

    // Runtime removal is asynchronous. A GPU claim remains reserved until the
    // Swarm manager confirms no services or nonterminal tasks on ANY healthy
    // Swarm node. Count legacy projection rows too: they may predate the
    // expand migration's backfill and must not bypass runtime verification.
    const [allocations, legacyAllocations] = await Promise.all([
      this.prisma.gpuAllocation.count({
        where: { singleApp: { appGroupId } },
      }),
      this.prisma.gpuDevice.count({
        where: { allocatedSingleApp: { appGroupId } },
      }),
    ]);
    if (allocations + legacyAllocations > 0 &&
        !await this.runtime.verifyRemovedGpuAppGroupRuntime(appGroupId)) {
      throw this.error(
        "AppGroupGpuRuntimeCleanupIncomplete",
        "Physical GPU workloads remain or one Swarm node is unverified",
        true,
      );
    }

    const deleted = await this.prisma.$transaction(async (tx) => {
      // Reserve and release paths share one transaction-wide lock.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      const group = await tx.appGroup.findFirst({
        where: { id: appGroupId, tenantId, status: "Deleting" },
        select: { id: true },
      });
      if (!group) return { count: 0 };

      // Config/Variable/Secret attachments reference their parent with
      // onDelete: Restrict while the parent cascades from the App Group. Delete
      // the group-owned bindings first so PostgreSQL cannot hit the historical
      // P2003 ConfigAttachment_configId_fkey during the cascade.
      await tx.configAttachment.deleteMany({
        where: {
          OR: [
            { config: { appGroupId } },
            { singleApp: { appGroupId } },
          ],
        },
      });
      await tx.variableAttachment.deleteMany({
        where: {
          OR: [
            { variable: { appGroupId } },
            { singleApp: { appGroupId } },
          ],
        },
      });
      await tx.secretAttachment.deleteMany({
        where: {
          OR: [
            { secret: { appGroupId } },
            { singleApp: { appGroupId } },
          ],
        },
      });

      const claims = await tx.gpuAllocation.findMany({
        where: { singleApp: { appGroupId } },
        select: { gpuUuid: true },
      });
      await tx.gpuAllocation.deleteMany({
        where: { singleApp: { appGroupId } },
      });
      for (const gpuUuid of new Set(claims.map((claim) => claim.gpuUuid))) {
        await reconcileGpuPrimary(tx, gpuUuid);
      }
      // Transitional safety for rows written before the join table existed.
      await tx.gpuDevice.updateMany({
        where: {
          allocatedSingleApp: { appGroupId },
          allocations: { none: {} },
        },
        data: {
          allocatedSingleAppId: null, allocationState: "Free", allocatedAt: null,
        },
      });
      // The FK cascade and GPU release succeed or roll back together.
      return tx.appGroup.deleteMany({
        where: { id: appGroupId, tenantId, status: "Deleting" },
      });
    });
    if (deleted.count === 0) {
      const remaining = await this.prisma.appGroup.findFirst({
        where: { id: appGroupId, tenantId },
        select: { status: true },
      });
      if (remaining) {
        throw this.error(
          "AppGroupDeletionStateChanged",
          "App Group deletion state changed during cleanup",
          true,
        );
      }
    }

    return {
      resourceId: appGroupId,
      result: {
        deleted: true,
        alreadyApplied: false,
        runtimeChanged: cleanup.changed,
      },
    };
  }

  private error(code: string, message: string, retryable: boolean) {
    return Object.assign(new Error(message), { code, retryable });
  }
}
