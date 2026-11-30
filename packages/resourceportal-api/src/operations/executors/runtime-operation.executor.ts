import { Injectable } from "@nestjs/common";
import { DeploymentStatus, RuntimeState, type Prisma } from "@prisma/client";
import { assertDeploymentExecutionNotAborted, databaseClock } from "../../internal/deployment-execution-lease";
import { StackRuntimeService } from "../../internal/stack-runtime.service";
import { PrismaService } from "../../prisma/prisma.service";
import type { OperationExecutor } from "../operation-executor";
import type { OperationRecord, OperationType } from "../operation.types";

type RuntimeSnapshot = {
  singleApps?: Array<{ id?: unknown; name?: unknown; desiredReplicas?: unknown }>;
};

type DeployedService = { name: string; desiredReplicas: number | null };

type ScaleTarget = {
  stackName: string;
  serviceName: string;
  singleAppId: string;
  replicas: number;
};

@Injectable()
export class RuntimeOperationExecutor implements OperationExecutor {
  readonly types = [
    "APP_GROUP_START",
    "APP_GROUP_STOP",
    "APP_GROUP_RESTART",
    "SINGLE_APP_START",
    "SINGLE_APP_STOP",
    "SINGLE_APP_RESTART",
  ] as const satisfies readonly OperationType[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: StackRuntimeService,
  ) {}

  async execute(operation: OperationRecord) {
    const resourceId = this.requireResourceId(operation);
    const isGroup = operation.type.startsWith("APP_GROUP_");
    const appGroupId = isGroup ? resourceId : this.input(operation).appGroupId;
    if (typeof appGroupId !== "string" || !operation.tenantId || !operation.leaseOwner ||
        operation.resourceType !== (isGroup ? "AppGroup" : "SingleApp") ||
        this.input(operation).appGroupId !== appGroupId ||
        (!isGroup && this.input(operation).singleAppId !== resourceId))
      throw this.error("OperationInputInvalid", "Runtime Operation identity unverified", false);
    const tenantId = operation.tenantId;
    return this.prisma.$transaction(async tx => {
      const key = "resourceportal:deployment-runtime:" + appGroupId;
      const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS "locked"`;
      if (!lock?.locked) throw this.error("RuntimeGroupBusy", "AppGroup runtime fence is busy", true);
      const group = await tx.appGroup.findFirst({
        where: { id: appGroupId, tenantId, status: { not: "Deleting" } },
        select: { currentDeploymentVersion: true },
      });
      if (!group) throw this.error("AppGroupMissing", "App Group not found", false);
      const guard = async () => {
        assertDeploymentExecutionNotAborted();
        // Keep the advisory lock transaction live; use fresh reads at
        // READ COMMITTED and the database wall clock after the reads.
        const live = await tx.operation.findFirst({
          where: { id: operation.id, tenantId, resourceId,
            resourceType: operation.resourceType, type: operation.type, status: "Running",
            attempt: operation.attempt, leaseOwner: operation.leaseOwner },
          select: { leaseExpiresAt: true },
        });
        const current = await tx.appGroup.findFirst({
          where: { id: appGroupId, tenantId, status: { not: "Deleting" },
            currentDeploymentVersion: group.currentDeploymentVersion,
            ...(!isGroup ? { singleApps: { some: { id: resourceId } } } : {}) },
          select: { id: true },
        });
        const active = await tx.appGroupDeployment.findFirst({
          where: { appGroupId, status: { in: ["Pending", "Deploying", "RollingBack"] } },
          select: { id: true },
        });
        const now = await databaseClock(tx);
        assertDeploymentExecutionNotAborted();
        if (!live?.leaseExpiresAt || live.leaseExpiresAt <= now)
          throw this.error("RuntimeLeaseLost", "Runtime Operation lease lost", false);
        if (!current || active) throw this.error("RuntimeDeploymentActive", "Runtime Operation superseded by deployment", false);
      };
      await guard();
      const result = await (isGroup ? this.executeAppGroup(operation, tx, guard) : this.executeSingleApp(operation, tx, guard));
      await guard();
      return result;
    }, { timeout: 900_000 });
  }

  private async executeAppGroup(operation: OperationRecord, tx: Prisma.TransactionClient, guard: () => Promise<void>) {
    const appGroupId = this.requireResourceId(operation);
    const appGroup = await tx.appGroup.findUnique({
      where: { id: appGroupId },
      include: { singleApps: { orderBy: { createdAt: "asc" } } },
    });
    if (!appGroup) throw this.error("AppGroupMissing", "App Group not found", false);

    const names = await this.deployedServiceNames(tx, appGroup.id, appGroup.currentDeploymentVersion);
    const stackName = this.stackName(appGroup.id);

    if (operation.type === "APP_GROUP_RESTART") {
      const targets = appGroup.singleApps.flatMap((singleApp) => {
        const deployedService = names.get(singleApp.id);
        if (
          !deployedService ||
          appGroup.runtimeState !== RuntimeState.Running ||
          singleApp.pendingDeletion ||
          singleApp.runtimeState !== RuntimeState.Running ||
          singleApp.desiredReplicas <= 0
        ) {
          return [];
        }
        return [{ stackName, serviceName: this.serviceName(deployedService.name) }];
      });
      if (targets.length === 0) {
        return { resourceId: appGroup.id, result: { restartedServices: 0 } };
      }
      const results = await this.runtime.restartServices(targets, false, guard);
      this.assertRuntimeResults(results);
      return { resourceId: appGroup.id, result: { restartedServices: targets.length } };
    }

    const targets: ScaleTarget[] = appGroup.singleApps.flatMap((singleApp) => {
      const deployedService = names.get(singleApp.id);
      if (!deployedService) return [];
      const replicas =
        operation.type === "APP_GROUP_STOP" ||
        appGroup.runtimeState === RuntimeState.Stopped ||
        singleApp.runtimeState === RuntimeState.Stopped ||
        singleApp.pendingDeletion
          ? 0
          : this.deployedReplicaTarget(deployedService);
      return [
        {
          stackName,
          serviceName: this.serviceName(deployedService.name),
          singleAppId: singleApp.id,
          replicas,
        },
      ];
    });
    await this.applyScaleTargets(targets, guard);
    return {
      resourceId: appGroup.id,
      result: { scaledServices: targets.length, runtimeState: appGroup.runtimeState },
    };
  }

  private async executeSingleApp(operation: OperationRecord, tx: Prisma.TransactionClient, guard: () => Promise<void>) {
    const singleAppId = this.requireResourceId(operation);
    const input = this.input(operation);
    const appGroupId = typeof input.appGroupId === "string" ? input.appGroupId : null;
    if (!appGroupId) {
      throw this.error("OperationInputInvalid", "SingleApp runtime operation requires appGroupId", false);
    }
    const appGroup = await tx.appGroup.findUnique({
      where: { id: appGroupId },
      include: { singleApps: { orderBy: { createdAt: "asc" } } },
    });
    if (!appGroup) throw this.error("AppGroupMissing", "App Group not found", false);
    const singleApp = appGroup.singleApps.find((item) => item.id === singleAppId);
    if (!singleApp) throw this.error("SingleAppMissing", "SingleApp not found", false);

    const names = await this.deployedServiceNames(tx, appGroup.id, appGroup.currentDeploymentVersion);
    const deployedService = names.get(singleApp.id);
    if (!deployedService) {
      if (operation.type === "SINGLE_APP_RESTART") {
        throw this.error("RestartServiceUnavailable", "No deployed Swarm service exists for SingleApp restart", false);
      }
      return { resourceId: singleApp.id, result: { runtimeApplied: false } };
    }
    const target = {
      stackName: this.stackName(appGroup.id),
      serviceName: this.serviceName(deployedService.name),
    };

    if (operation.type === "SINGLE_APP_RESTART") {
      if (
        appGroup.runtimeState !== RuntimeState.Running ||
        singleApp.runtimeState !== RuntimeState.Running ||
        singleApp.pendingDeletion ||
        singleApp.desiredReplicas <= 0
      ) {
        throw this.error("RestartPreconditionChanged", "SingleApp was stopped or deleted before its queued restart could execute", false);
      }
      const results = await this.runtime.restartServices([target], true, guard);
      this.assertRuntimeResults(results, true);
      return { resourceId: singleApp.id, result: { restartedServices: 1 } };
    }

    const replicas =
      operation.type === "SINGLE_APP_START" &&
      appGroup.runtimeState === RuntimeState.Running &&
      singleApp.runtimeState === RuntimeState.Running &&
      !singleApp.pendingDeletion
        ? this.deployedReplicaTarget(deployedService)
        : 0;
    await this.applyScaleTargets([{ ...target, singleAppId, replicas }], guard);
    return { resourceId: singleApp.id, result: { replicas } };
  }

  private async applyScaleTargets(targets: ScaleTarget[], guard: () => Promise<void>) {
    if (targets.length === 0) return;
    const results = await this.runtime.scaleServices(targets, guard);
    this.assertRuntimeResults(results);
  }

  private async deployedServiceNames(tx: Prisma.TransactionClient, appGroupId: string, currentVersion: number | null) {
    if (currentVersion === null) return new Map<string, DeployedService>();
    const deployment = await tx.appGroupDeployment.findFirst({
      where: {
        appGroupId,
        version: currentVersion,
        status: DeploymentStatus.Succeeded,
      },
      select: { stackConfig: true },
    });
    if (!deployment?.stackConfig) return new Map<string, DeployedService>();
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = JSON.parse(deployment.stackConfig) as RuntimeSnapshot;
    } catch {
      throw this.error("DeploymentSnapshotInvalid", "Current deployment snapshot is invalid", false);
    }
    const names = new Map<string, DeployedService>();
    for (const app of snapshot.singleApps ?? []) {
      if (typeof app.id === "string" && typeof app.name === "string") {
        names.set(app.id, {
          name: app.name,
          desiredReplicas: typeof app.desiredReplicas === "number" &&
            Number.isSafeInteger(app.desiredReplicas) && app.desiredReplicas >= 0
              ? app.desiredReplicas : null,
        });
      }
    }
    return names;
  }

  private deployedReplicaTarget(service: DeployedService): number {
    if (service.desiredReplicas === null) {
      throw this.error("DeploymentSnapshotInvalid", "Deployed replica count is unavailable", false);
    }
    // A saved draft is not a deployment. Runtime start may only scale to the
    // last succeeded snapshot, which is also the capacity reservation baseline.
    return service.desiredReplicas;
  }

  private assertRuntimeResults(results: Array<{ exitCode: number; stderr: string; command: string }>, unknownOnTimeout = false) {
    const failed = results.find((result) => result.exitCode !== 0);
    if (failed) {
      if (unknownOnTimeout && failed.exitCode === 124) {
        throw this.error("RestartOutcomeUnknown", "Swarm restart did not converge before the runtime command ended; outcome must be inspected before retry", false);
      }
      throw this.error(
        "RuntimeOperationFailed",
        failed.stderr || `${failed.command} exited with ${failed.exitCode}`,
        true,
      );
    }
  }

  private input(operation: OperationRecord): Record<string, unknown> {
    return typeof operation.input === "object" && operation.input !== null
      ? (operation.input as Record<string, unknown>)
      : {};
  }

  private requireResourceId(operation: OperationRecord) {
    if (!operation.resourceId) {
      throw this.error("OperationResourceRequired", "Runtime Operation has no resource id", false);
    }
    return operation.resourceId;
  }

  private stackName(appGroupId: string) {
    return `rp_${appGroupId.replaceAll("-", "_")}`;
  }

  private serviceName(name: string) {
    return name.replaceAll("-", "_");
  }

  private error(code: string, message: string, retryable: boolean) {
    return Object.assign(new Error(message), { code, retryable });
  }
}
