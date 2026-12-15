import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  AppGroupDeployment,
  DeploymentPhase,
  DeploymentStatus,
  Prisma,
} from "@prisma/client";
import {
  deriveAppGroupDriftStatus,
  ExpectedRuntimeService,
} from "../app-groups/runtime-drift";
import { mapAppGroupDeployment } from "../app-groups/app-groups.view";
import type { OperationRecord } from "../operations/operation.types";
import { PrismaService } from "../prisma/prisma.service";
import { ClaimDeploymentDto } from "./dto/claim-deployment.dto";
import { HeartbeatDeploymentDto } from "./dto/heartbeat-deployment.dto";
import { DeploymentExecutionService } from "./deployment-execution.service";
import { assertDeploymentExecutionNotAborted, assertExecutionLeaseCurrent, finalizeDeploymentMirror, lockDeploymentExecution, findQueuedGroupRuntimeOperations } from "./deployment-execution-lease";
import { parse } from "yaml";
import { deploymentArtifactMatches } from "./deployment-artifact";
import { StackRolloutService } from "./stack-rollout.service";
import { StackRuntimeService } from "./stack-runtime.service";

type RecoverySnapshot = {
  appGroup: {
    runtimeState: string;
    id?: string;
    tenantId?: string;
  };
  singleApps: Array<{
    id: string;
    name: string;
    image: string;
    desiredReplicas: number;
    runtimeState: string;
    resources?: { cpu: string | number; memoryBytes: string; gpu: number; gpuUuid?: string | null; gpuNodeId?: string | null };
  }>;
};

type RollbackTarget = AppGroupDeployment & {
  stackConfig: string;
};

type RecoveryWorkerInternals = {
  provisionArtifacts(
    deploymentId: string,
    workerId: string,
  ): Promise<ReturnType<typeof mapAppGroupDeployment>>;
  applyRenderedStack(
    deploymentId: string,
    workerId: string,
  ): Promise<ReturnType<typeof mapAppGroupDeployment>>;
  waitForRollout(
    deploymentId: string,
    workerId: string,
  ): Promise<ReturnType<typeof mapAppGroupDeployment>>;
  renderStack(stackConfig: string | null): string;
  ensureDeploymentArtifact(deploymentId: string, authority?: { deploymentId: string; owner: string }): Promise<{
    renderedStack: string;
    sha256: string;
  }>;
};

@Injectable()
export class DeploymentRecoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly worker: DeploymentExecutionService,
    private readonly stackRollout: StackRolloutService,
    private readonly stackRuntime: StackRuntimeService,
  ) {}


  /**
   * An operator may reconcile an already-applied rollback, never replay it.
   * Keep the original deployment and Operation identity/history. No release
   * of capacity is allowed until runtime and ownership evidence is complete.
   */
  async reconcileOrphanedRollback(operation: OperationRecord, leaseSeconds: number) {
    const owner = operation.leaseOwner;
    const tenantId = operation.tenantId;
    const id = operation.id;
    const input = operation.input as Record<string, unknown> | null;
    const marker = input?.rollbackReconciliation as { protocol?: string; requestedAt?: string; key?: string; requestedBy?: string; targetId?: string | null; targetVersion?: number | null; mode?: string; sourceStatus?: string; sourcePhase?: string; previousRollbackTargetVersion?: number | null; restoreHistoricalRuntimeIntent?: boolean } | undefined;
    const reject = (reason: string): never => { throw Object.assign(new ConflictException(reason), { code: reason, retryable: reason === "DeploymentRuntimeBusy" || reason === "DeploymentLeaseActive" }); };
    if (!owner || !tenantId || operation.resourceId !== id ||
        operation.resourceType !== "AppGroupDeployment" ||
        !["APP_GROUP_DEPLOY", "APP_GROUP_ROLLBACK"].includes(operation.type) ||
        operation.status !== "RollingBack" || !marker || !["inspection-v1", "restore-v2"].includes(marker.protocol ?? "") ||
        typeof marker.requestedAt !== "string" || !Number.isFinite(Date.parse(marker.requestedAt)) ||
        !marker.key || !marker.requestedBy ||
        (marker.mode === "runtime-absent"
          ? marker.targetId !== null || marker.targetVersion !== null
          : (marker.mode !== undefined && marker.mode !== "previous-version") ||
            !marker.targetId || !Number.isSafeInteger(marker.targetVersion))) return reject("RollbackReconciliationIdentityUnverified");
    const restoration = marker.protocol === "restore-v2";
    const restoreIntent = restoration && marker.restoreHistoricalRuntimeIntent === true;
    const preApplySource = marker.sourceStatus === "Deploying" &&
      ["Validating", "PreparingArtifacts", "GeneratingStack"].includes(marker.sourcePhase ?? "");
    const unpinnedPreApplyRuntime = preApplySource && !restoration && marker.mode !== "runtime-absent";
    if (marker.restoreHistoricalRuntimeIntent === true && !restoration)
      return reject("RollbackReconciliationIdentityUnverified");
    const assertPreApplyBoundary = async (tx: Prisma.TransactionClient) => {
      if (!preApplySource) return;
      const [applied] = await tx.$queryRaw<Array<{ applied?: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM "DeploymentEvent"
          WHERE "deploymentId" = ${id}::uuid AND phase = 'ApplyingStack'
        ) AS "applied"
      `;
      if (applied?.applied) return reject("RollbackReservationBoundaryUnverified");
    };
    let mutationArmed = false;
    const mutationBoundary = { operationId: id, event: "OrphanRestorationMutationBoundary",
      details: { path: ["key"], equals: marker.key } } satisfies Prisma.OperationEventWhereInput;
    const databaseNow = async (tx: Prisma.TransactionClient) => {
      const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
      if (!row?.now) return reject("RollbackReconciliationClockUnavailable");
      return row.now;
    };
    const lockOperation = async (tx: Prisma.TransactionClient) => {
      assertDeploymentExecutionNotAborted();
      // The clock is sampled only after acquiring both rows, in the same
      // order as the operations repository. Never renew a pre-lock expiry.
      await tx.$queryRaw`SELECT id FROM "Operation" WHERE id = ${id}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "AppGroupDeployment" WHERE id = ${id}::uuid FOR UPDATE`;
      const now = await databaseNow(tx);
      assertDeploymentExecutionNotAborted();
      const live = await tx.operation.findFirst({
        where: { id, tenantId, resourceId: id, resourceType: "AppGroupDeployment",
          type: operation.type, status: "RollingBack", leaseOwner: owner, leaseExpiresAt: { gt: now },
          attempt: operation.attempt },
      });
      const current = (live?.input as Record<string, unknown> | null)?.rollbackReconciliation as typeof marker;
      if (!live || !current || current.protocol !== marker.protocol || current.requestedAt !== marker.requestedAt ||
          current.key !== marker.key || current.targetId !== marker.targetId ||
          current.targetVersion !== marker.targetVersion || current.requestedBy !== marker.requestedBy ||
          current.mode !== marker.mode || current.sourceStatus !== marker.sourceStatus ||
          current.sourcePhase !== marker.sourcePhase ||
          current.previousRollbackTargetVersion !== marker.previousRollbackTargetVersion ||
          current.restoreHistoricalRuntimeIntent !== marker.restoreHistoricalRuntimeIntent) return reject("RollbackReconciliationLeaseLost");
      return { live, now };
    };
    const assertRuntimeQueueDrained = async (tx: Prisma.TransactionClient, appGroupId: string) => {
      if ((await findQueuedGroupRuntimeOperations(tx, appGroupId)).length)
        return reject("OrphanRuntimeOperationsNotDrained");
    };
    const deployment = await this.prisma.$transaction(async tx => {
      const { live, now } = await lockOperation(tx);
      const candidate = await tx.appGroupDeployment.findFirst({
        where: { id, appGroup: { tenantId, tenant: { status: "Active" } }, status: "RollingBack",
          phase: "RollingBack", rollbackTargetVersion: marker.targetVersion },
      });
      if (!candidate || candidate.correlationId !== input?.correlationId ||
          candidate.appGroupId !== input.appGroupId || candidate.version !== input.version ||
          (marker.targetVersion !== null && marker.targetVersion! >= candidate.version)) return reject("RollbackReconciliationIdentityUnverified");
      const claimed = await tx.appGroupDeployment.updateMany({
        where: { id, status: "RollingBack", phase: "RollingBack", rollbackTargetVersion: marker.targetVersion,
          OR: [{ leaseOwner: null, leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
        data: { leaseOwner: owner, leaseExpiresAt: live.leaseExpiresAt, heartbeatAt: now },
      });
      if (claimed.count !== 1) return reject("DeploymentLeaseActive");
      await this.createEvent(tx, id, { phase: DeploymentPhase.RollingBack, level: "Info",
        message: "Inspection-only rollback reconciliation claimed" });
      return tx.appGroupDeployment.findUniqueOrThrow({ where: { id } });
    });
    const assertHistoricalIntent = (snapshot: RecoverySnapshot, group: {
      runtimeState: string; singleApps: Array<{ id: string; runtimeState: string; pendingDeletion: boolean }>;
    }) => {
      if (!["Running", "Stopped"].includes(group.runtimeState) ||
          !["Running", "Stopped"].includes(snapshot.appGroup.runtimeState))
        return reject("OrphanRuntimeIntentUnverified");
      for (const app of snapshot.singleApps) {
        const current = group.singleApps.find(row => row.id === app.id);
        if (!current || !["Running", "Stopped"].includes(current.runtimeState) ||
            !["Running", "Stopped"].includes(app.runtimeState))
          return reject("OrphanRuntimeIntentUnverified");
        const historicalReplicas = this.effectiveReplicas(snapshot, app);
        const intendedReplicas = group.runtimeState === "Running" && current.runtimeState === "Running" &&
          !current.pendingDeletion ? app.desiredReplicas : 0;
        // Never undo a separate pending-deletion draft. A new explicit intent
        // authorization can change runtime state, not delete or rewrite drafts.
        if (historicalReplicas > 0 && current.pendingDeletion)
          return reject("OrphanRuntimeIntentMismatch");
        if (historicalReplicas !== intendedReplicas && !restoreIntent)
          return reject("OrphanRuntimeIntentMismatch");
      }
    };
    const assertRestoreAuthority = async (target: AppGroupDeployment | null, armMutation = false) => {
      await this.prisma.$transaction(async tx => {
        const { now } = await lockOperation(tx);
        const current = await tx.appGroupDeployment.findFirst({
          where: { id, appGroupId: deployment.appGroupId, status: "RollingBack", phase: "RollingBack",
            leaseOwner: owner, leaseExpiresAt: { gt: now }, rollbackTargetVersion: marker.targetVersion },
        });
        const group = await tx.appGroup.findFirst({
          where: { id: deployment.appGroupId, tenantId, tenant: { status: "Active" },
            currentDeploymentVersion: marker.targetVersion, status: { in: ["Ready", "Error"] } },
          include: { singleApps: { select: { id: true, name: true, runtimeState: true, pendingDeletion: true } } },
        });
        const latest = await tx.appGroupDeployment.findFirst({
          where: { appGroupId: deployment.appGroupId }, orderBy: { version: "desc" },
        });
        const conflicting = await tx.appGroupDeployment.findFirst({
          where: { appGroupId: deployment.appGroupId, id: { not: id },
            status: { in: target ? ["Pending", "Deploying", "RollingBack"] :
              ["Succeeded", "RolledBack", "Pending", "Deploying", "RollingBack"] } },
        });
        if (!current || !group || group.currentDeploymentVersion !== marker.targetVersion ||
            latest?.id !== id || conflicting || current.stackConfig !== deployment.stackConfig ||
            current.correlationId !== deployment.correlationId)
          return reject("RollbackReservationBoundaryUnverified");
        await assertPreApplyBoundary(tx);
        if (target) {
          const persisted = await tx.appGroupDeployment.findUnique({ where: { id: target.id } });
          if (persisted?.status !== "Succeeded" || persisted.version !== marker.targetVersion ||
              persisted.stackConfig !== target.stackConfig || persisted.renderedStack !== target.renderedStack ||
              persisted.renderedStackSha256 !== target.renderedStackSha256)
            return reject("RollbackTargetUnverified");
        }
        for (const artifact of [deployment.stackConfig, ...(target ? [target.stackConfig] : [])]) {
          if (!artifact) return reject("RollbackSnapshotIdentityUnverified");
          const snapshot = this.parseSnapshot(artifact);
          if (snapshot.appGroup?.id !== group.id || snapshot.appGroup.tenantId !== tenantId ||
              !Array.isArray(snapshot.singleApps) || snapshot.singleApps.some(app =>
                !group.singleApps.some(row => row.id === app.id && row.name === app.name)) ||
              !await this.worker.verifyRollbackArtifactOwnership(artifact, group.id, tx))
            return reject("OrphanRestorationOwnershipUnverified");
        }
        if (target?.stackConfig) assertHistoricalIntent(this.parseSnapshot(target.stackConfig), group);
        await assertRuntimeQueueDrained(tx, group.id);
        // Durable, committed before a possible Docker mutation. A process
        // crash, lost acknowledgement or later contention cannot refund/replay
        // this request. A fresh explicit request is a separate authority.
        if (armMutation && !mutationArmed) {
          if (await tx.operationEvent.findFirst({ where: mutationBoundary }))
            return reject("OrphanRestorationOutcomeUnknown");
          await tx.operationEvent.create({ data: {
            operationId: id, phase: "RollingBack", level: "Info",
            event: "OrphanRestorationMutationBoundary",
            message: "Restoration may issue runtime mutations; automatic replay disabled",
            details: { key: marker.key!, protocol: marker.protocol!, attempt: operation.attempt,
              correlationId: deployment.correlationId },
          } });
        }
        const finished = await databaseNow(tx);
        if (!current.leaseExpiresAt || current.leaseExpiresAt <= finished)
          return reject("RollbackReconciliationLeaseLost");
        // lockOperation checks the Operation again after potentially long ownership reads.
        await lockOperation(tx);
      });
      if (armMutation) mutationArmed = true;
    };
    const allowedServiceNames = (artifact: string | null, stackName: string) => {
      if (!artifact) return reject("RollbackSnapshotIdentityUnverified");
      const snapshot = this.parseSnapshot(artifact);
      if (snapshot.appGroup?.id !== deployment.appGroupId || snapshot.appGroup.tenantId !== tenantId ||
          !Array.isArray(snapshot.singleApps) || snapshot.singleApps.some(app =>
            !app.id || !/^[a-z0-9_-]+$/i.test(app.name)) ||
          new Set(snapshot.singleApps.map(app => this.serviceName(app.name))).size !== snapshot.singleApps.length)
        return reject("RollbackSnapshotIdentityUnverified");
      return snapshot.singleApps.map(app => stackName + "_" + this.serviceName(app.name));
    };
    try {
      if (restoration && await this.prisma.$transaction(tx =>
        tx.operationEvent.findFirst({ where: mutationBoundary })))
        return reject("OrphanRestorationOutcomeUnknown");
      if (marker.mode === "runtime-absent") {
        // First deployment with no committed runtime version: do not claim a
        // rollback or success. Only close as Failed after positive absence
        // evidence for all services/tasks, preserving GPU and draft ownership.
        const stackName = this.stackName(deployment.appGroupId);
        const deadline = Date.now() + Math.min(Math.max(leaseSeconds * 1000 - 1000, 1000), 180_000);
        const verifyAbsent = async () => {
          assertDeploymentExecutionNotAborted();
          if (Date.now() >= deadline || !await this.stackRuntime.verifyStackServicesAbsent(stackName))
            return reject("OrphanRuntimeAbsenceUnverified");
          const census = await this.stackRollout.verifyStackTaskCensus(stackName, [], deadline);
          if (!census.success) return reject(census.reason);
          if (!await this.stackRuntime.verifyStackServicesAbsent(stackName) || Date.now() >= deadline)
            return reject("OrphanRuntimeAbsenceUnverified");
        };
        return await this.prisma.$transaction(async tx => {
          const key = "resourceportal:deployment-runtime:" + deployment.appGroupId;
          const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS "locked"`;
          if (!rows[0]?.locked) return reject("DeploymentRuntimeBusy");
          await assertRuntimeQueueDrained(tx, deployment.appGroupId);
          if (restoration) {
            const names = new Set(allowedServiceNames(deployment.stackConfig, stackName));
            const guard = async () => {
              await tx.$queryRaw`SELECT 1`;
              await assertRestoreAuthority(null, true);
            };
            await tx.$queryRaw`SELECT 1`;
            await assertRestoreAuthority(null);
            if (!await this.stackRuntime.removeOwnedOrphanServices(stackName, names, guard))
              return reject("OrphanRestorationServiceOwnershipUnverified");
          }
          await verifyAbsent();
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('resourceportal:capacity:swarm', 0)) IS NULL`;
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL`;
          const { live, now: lockedAt } = await lockOperation(tx);
          const current = await tx.appGroupDeployment.findFirst({
            where: { id, appGroupId: deployment.appGroupId, status: "RollingBack", phase: "RollingBack",
              leaseOwner: owner, leaseExpiresAt: { gt: lockedAt }, rollbackTargetVersion: null },
          });
          const group = await tx.appGroup.findFirst({
            where: { id: deployment.appGroupId, tenantId, tenant: { status: "Active" },
              currentDeploymentVersion: null, status: { in: ["Ready", "Error"] } },
            include: { tenant: { select: { name: true } } },
          });
          const latest = await tx.appGroupDeployment.findFirst({
            where: { appGroupId: deployment.appGroupId }, orderBy: { version: "desc" },
          });
          const conflicting = await tx.appGroupDeployment.findFirst({
            where: { appGroupId: deployment.appGroupId, id: { not: id },
              status: { in: ["Succeeded", "RolledBack", "Pending", "Deploying", "RollingBack"] } },
          });
          if (!current || !group || group.currentDeploymentVersion !== null || latest?.id !== id || conflicting ||
              current.stackConfig !== deployment.stackConfig || current.correlationId !== deployment.correlationId)
            return reject("RollbackReservationBoundaryUnverified");
          await assertRuntimeQueueDrained(tx, deployment.appGroupId);
          await verifyAbsent();
          await assertRuntimeQueueDrained(tx, deployment.appGroupId);
          const now = await databaseNow(tx);
          if (!live.leaseExpiresAt || live.leaseExpiresAt <= now ||
              !current.leaseExpiresAt || current.leaseExpiresAt <= now) return reject("RollbackReconciliationLeaseLost");
          const result = { deploymentId: id, version: deployment.version, deploymentStatus: "Failed",
            phase: "Completed", rollbackTargetVersion: null, reconciliationOnly: !restoration,
            restorationAuthorized: restoration, runtimeAbsentVerified: true };
          const errorCode = "OrphanRuntimeAbsentVerified";
          const errorMessage = "No committed version or live runtime remains; orphan reconciled without replay";
          const next = await tx.appGroupDeployment.update({
            where: { id, status: "RollingBack", leaseOwner: owner, leaseExpiresAt: { gt: now } },
            data: { status: "Failed", phase: "Completed", completedAt: now, errorCode, errorMessage,
              leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null },
          });
          await tx.appGroup.update({ where: { id: deployment.appGroupId },
            data: { hasPendingChanges: true, status: "Error", driftStatus: "Unknown" } });
          await tx.operation.update({
            where: { id, status: "RollingBack", leaseOwner: owner, attempt: operation.attempt, leaseExpiresAt: { gt: now } },
            data: { status: "Failed", phase: "Completed", result, completedAt: now, errorCode, errorMessage,
              leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now },
          });
          await this.createEvent(tx, id, { phase: DeploymentPhase.Completed, level: "Info",
            message: restoration ? "Authorized scoped cleanup verified absence; no GPU release" : "Inspection-only reconciliation verified absence; no deployment replay or GPU release" });
          await tx.operationEvent.create({ data: { operationId: id, phase: "Completed", level: "Info",
            event: "OrphanRuntimeAbsenceReconciled", message: "Orphan deployment and Operation closed as Failed",
            details: { ...result, key: marker.key!, correlationId: deployment.correlationId } } });
          await tx.auditLogEntry.create({ data: { tenantId, tenantName: group.tenant.name,
            actor: "system", actorName: "Deployment Worker", action: restoration ? "appgroup.orphan.absence.restoration.completed" : "appgroup.orphan.absence.reconciliation.completed",
            resourceType: "AppGroup", resourceId: group.id, resourceName: group.name, result: "Success",
            correlationId: deployment.correlationId, changes: { ...result, requestedBy: marker.requestedBy! } } });
          const finishedAt = await databaseNow(tx);
          assertDeploymentExecutionNotAborted();
          if (live.leaseExpiresAt <= finishedAt || current.leaseExpiresAt <= finishedAt)
            return reject("RollbackReconciliationLeaseLost");
          return mapAppGroupDeployment(next);
        }, { timeout: 240_000 });
      }
      if (!marker.targetId || typeof marker.targetVersion !== "number") return reject("RollbackTargetUnverified");
      const target = await this.prisma.appGroupDeployment.findFirst({
        where: { id: marker.targetId, appGroupId: deployment.appGroupId, version: marker.targetVersion,
          status: "Succeeded", stackConfig: { not: null } },
      });
      if (!target?.stackConfig || !deployment.stackConfig) return reject("RollbackTargetUnverified");
      const targetSnapshot = this.parseSnapshot(target.stackConfig);
      const failedSnapshot = this.parseSnapshot(deployment.stackConfig);
      const stackName = this.stackName(deployment.appGroupId);
      const exclusiveGpuServices = new Set<string>();
      try {
        const rendered = target.renderedStack
          ? parse(target.renderedStack) as { services?: Record<string, {
            deploy?: { resources?: { reservations?: { generic_resources?: unknown } } };
          }> }
          : null;
        for (const [name, service] of Object.entries(rendered?.services ?? {})) {
          const generic = service.deploy?.resources?.reservations?.generic_resources;
          if (Array.isArray(generic) && generic.some((entry) =>
            typeof entry === "object" && entry !== null &&
            (entry as { discrete_resource_spec?: { kind?: unknown } })
              .discrete_resource_spec?.kind === "NVIDIA-GPU")) exclusiveGpuServices.add(name);
        }
      } catch {
        // A malformed artifact is rejected later by the ownership/artifact checks.
      }
      const validateSnapshot = (snapshot: RecoverySnapshot, exclusive = exclusiveGpuServices) => {
        if (snapshot.appGroup?.id !== deployment.appGroupId || snapshot.appGroup.tenantId !== tenantId ||
            !Array.isArray(snapshot.singleApps) || !snapshot.singleApps.length ||
            !["Running","Stopped"].includes(snapshot.appGroup.runtimeState) ||
            new Set(snapshot.singleApps.map(app => app.id)).size !== snapshot.singleApps.length ||
            new Set(snapshot.singleApps.map(app => this.serviceName(app.name))).size !== snapshot.singleApps.length)
          return reject("RollbackSnapshotIdentityUnverified");
        return snapshot.singleApps.map(app => {
          const resource = app.resources;
          const cpuNano = Math.round(Number(resource?.cpu) * 1e9);
          const memoryBytes = Number(resource?.memoryBytes);
          if (!app.id || !/^[a-z0-9_-]+$/i.test(app.name) || !app.image ||
              !Number.isSafeInteger(app.desiredReplicas) || app.desiredReplicas < 0 ||
              !["Running","Stopped"].includes(app.runtimeState) ||
              !resource || !Number.isSafeInteger(cpuNano) || cpuNano <= 0 ||
              !Number.isSafeInteger(memoryBytes) || memoryBytes <= 0 || ![0,1].includes(resource.gpu) ||
              (resource.gpu === 1 && (!resource.gpuUuid || !resource.gpuNodeId))) return reject("RollbackSnapshotResourcesUnverified");
          return { name: stackName + "_" + this.serviceName(app.name),
            image: app.image, desiredReplicas: this.effectiveReplicas(snapshot, app),
            resources: { cpuNano, memoryBytes, gpuUuid: resource.gpu === 1 ? resource.gpuUuid! : null,
              gpuNodeId: resource.gpu === 1 ? resource.gpuNodeId! : null,
              gpuReservation: exclusive.has(this.serviceName(app.name)) ? "exclusive" as const : "shared" as const } };
        });
      };
      const expected = validateSnapshot(targetSnapshot);
      validateSnapshot(failedSnapshot, new Set());
      // The persisted successful snapshot is the authority for historical
      // image identity, never the currently observed mutable tag. Pre-apply
      // failures may still prove the unchanged runtime by its live immutable
      // digest only when the deployment never entered stack application.
      if (expected.some(service => !/^[^@]+@sha256:[a-f0-9]{64}$/.test(service.image))) {
        if (!unpinnedPreApplyRuntime)
          return reject("RollbackHistoricalImageDigestUnverified");
        await this.prisma.$transaction(tx => assertPreApplyBoundary(tx));
      }
      const imageMatches = (expectedImage: string, actualImage: string) => {
        if (expectedImage === actualImage) return true;
        if (!unpinnedPreApplyRuntime || !/^[^@]+$/.test(expectedImage)) return false;
        const prefix = expectedImage + "@sha256:";
        return actualImage.startsWith(prefix) &&
          /^[a-f0-9]{64}$/.test(actualImage.slice(prefix.length));
      };
      if (restoration) {
        await assertRestoreAuthority(target);
        if (!target.renderedStack || !target.renderedStackSha256 ||
            !deploymentArtifactMatches(target.renderedStack, target.renderedStackSha256))
          return reject("OrphanRestorationArtifactUnverified");
        const rendered = parse(target.renderedStack) as { services?: Record<string, { image?: unknown }> } | null;
        const services = rendered?.services;
        if (!services || Object.keys(services).length !== expected.length ||
            expected.some(service => services[service.name.slice(stackName.length + 1)]?.image !== service.image))
          return reject("OrphanRestorationArtifactUnverified");
        const names = new Set([...allowedServiceNames(target.stackConfig, stackName),
          ...allowedServiceNames(deployment.stackConfig, stackName)]);
        const guard = async () => {
          await assertRestoreAuthority(target);
          if (!await this.stackRuntime.inspectOwnedOrphanServices(stackName, names))
            return reject("OrphanRestorationServiceOwnershipUnverified");
          // Inventory reads can outlive the lease; persist boundary in a
          // separate committed transaction before the guarded Docker request.
          await assertRestoreAuthority(target, true);
        };
        // This method acquires the shared runtime fence and propagates the
        // callback immediately before each network/stack mutation.
        const applied = await this.worker.applyDeploymentArtifactWithRegistryAuth(target.stackConfig, {
          stackName, appGroupId: deployment.appGroupId, renderedStack: target.renderedStack,
          artifactSha256: target.renderedStackSha256, beforeApply: guard,
        });
        if (applied.exitCode !== 0) return reject("OrphanRestorationApplyUnverified");
      }
      const deadline = Date.now() + Math.min(Math.max(leaseSeconds * 1000 - 1000, 1000), 180_000);
      // Require exactly the historical immutable image reference for both
      // service and task census, without promoting runtime evidence to authority.
      const inspect = async () => {
        const observed = await this.stackRuntime.inspectStackServices(stackName, { requireImmutableImage: true, deadline });
        if (!observed) return reject("RollbackRuntimeUnverified");
        if (observed.length !== expected.length ||
            deriveAppGroupDriftStatus(expected, observed) !== "InSync")
          return reject(restoration ? "RollbackRuntimeChanged" : "RollbackRuntimeUnverified");
        return expected.map(service => {
          const actual = observed.find(row => row.name === service.name);
          if (!actual || actual.runningReplicas !== service.desiredReplicas ||
              actual.desiredReplicas !== service.desiredReplicas ||
              !imageMatches(service.image, actual.image))
            return reject("RollbackRuntimeImageOrReplicasMismatch");
          return { ...service, image: actual.image };
        });
      };
      return await this.prisma.$transaction(async tx => {
        const key = "resourceportal:deployment-runtime:" + deployment.appGroupId;
        const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS "locked"`;
        if (!rows[0]?.locked) return reject("DeploymentRuntimeBusy");
        await assertRuntimeQueueDrained(tx, deployment.appGroupId);
        // Detached stack deploy may return while a previous task is still
        // terminating. Wait only for observable rollout transitions, never
        // repeat the apply. Keep the per-group fence, but do not hold capacity
        // or lease row locks across Docker reads or the poll delay.
        const assertObservationAuthority = async () => {
          assertDeploymentExecutionNotAborted();
          if (Date.now() >= deadline) return reject("OrphanRestorationConvergenceTimeout");
          await tx.$queryRaw`SELECT 1`;
          await assertRestoreAuthority(target);
          await tx.$queryRaw`SELECT 1`;
          assertDeploymentExecutionNotAborted();
          if (Date.now() >= deadline) return reject("OrphanRestorationConvergenceTimeout");
        };
        const transient = (reason: string) =>
          reason === "RollbackRuntimeChanged" || reason === "RollbackRuntimeImageOrReplicasMismatch" ||
          /^(PreviousOrNonRunningTask|TaskCountMismatch|TaskImageMismatch|TaskResourceMismatch|UnexpectedLiveService):/.test(reason);
        let consecutiveProofs = 0;
        while (consecutiveProofs < 2) {
          if (restoration) await assertObservationAuthority();
          let reason: string | null = null;
          try {
            const observed = await inspect();
            const census = await this.stackRollout.verifyStackTaskCensus(stackName, observed, deadline);
            if (!census.success) reason = census.reason;
          } catch (error) {
            // Only our explicit observation-mismatch exceptions can be
            // retried. DB, lease, malformed/unavailable observations and
            // other exceptions still fail closed immediately.
            if (!(error instanceof ConflictException) || !restoration ||
                !("code" in error) || typeof error.code !== "string" ||
                !transient(error.code)) throw error;
            reason = error.code;
          }
          if (restoration) await assertObservationAuthority();
          if (reason === null) {
            consecutiveProofs++;
            continue;
          }
          if (!restoration || !transient(reason)) return reject(reason);
          consecutiveProofs = 0;
          const remaining = deadline - Date.now();
          if (remaining <= 0) return reject("OrphanRestorationConvergenceTimeout");
          await new Promise<void>(resolve => setTimeout(resolve, Math.min(1_000, remaining)));
        }
        // Serialize accounting and GPU claim changes with finalization.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('resourceportal:capacity:swarm', 0)) IS NULL`;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL`;
        const { live, now: lockedAt } = await lockOperation(tx);
        await assertPreApplyBoundary(tx);
        const current = await tx.appGroupDeployment.findFirst({
          where: { id, appGroupId: deployment.appGroupId, status: "RollingBack", phase: "RollingBack",
            leaseOwner: owner, leaseExpiresAt: { gt: lockedAt }, rollbackTargetVersion: target.version },
        });
        if (!current || current.stackConfig !== deployment.stackConfig || current.correlationId !== deployment.correlationId ||
            Date.now() >= deadline) return reject("RollbackReconciliationLeaseLost");
        const group = await tx.appGroup.findFirst({
          where: { id: deployment.appGroupId, tenantId, tenant: { status: "Active" } },
          include: { tenant: { select: { name: true } }, singleApps: { select: { id: true, name: true, runtimeState: true, pendingDeletion: true } } },
        });
        if (!group || !["Ready","Error"].includes(group.status) ||
            group.currentDeploymentVersion !== target.version) return reject("RollbackReservationBoundaryUnverified");
        const latest = await tx.appGroupDeployment.findFirst({
          where: { appGroupId: deployment.appGroupId }, orderBy: { version: "desc" },
        });
        const persistedTarget = await tx.appGroupDeployment.findUnique({ where: { id: target.id } });
        const otherActive = await tx.appGroupDeployment.findFirst({
          where: { appGroupId: deployment.appGroupId, id: { not: id }, status: { in: ["Pending", "Deploying", "RollingBack"] } },
          select: { id: true },
        });
        if (latest?.id !== id || otherActive || persistedTarget?.status !== "Succeeded" ||
            persistedTarget.stackConfig !== target.stackConfig) return reject("RollbackReservationBoundaryUnverified");
        if ([...targetSnapshot.singleApps, ...failedSnapshot.singleApps].some(app =>
            !group.singleApps.some(row => row.id === app.id && row.name === app.name)))
          return reject("RollbackSingleAppOwnershipUnverified");
        if (!await this.worker.verifyRollbackArtifactOwnership(target.stackConfig, deployment.appGroupId, tx) ||
            !await this.worker.verifyRollbackArtifactOwnership(deployment.stackConfig, deployment.appGroupId, tx))
          return reject("GpuRollbackOwnershipNotVerified");
        // The earlier proof may have preceded a wait for accounting locks.
        // Re-observe while the runtime and finalization locks are all held.
        await assertRuntimeQueueDrained(tx, deployment.appGroupId);
        const finalObserved = await inspect();
        const finalCensus = await this.stackRollout.verifyStackTaskCensus(stackName, finalObserved, deadline);
        if (!finalCensus.success) return reject(finalCensus.reason);
        await assertRuntimeQueueDrained(tx, deployment.appGroupId);
        assertHistoricalIntent(targetSnapshot, group);
        // Preserve every GPU claim and all unrelated draft
        // records. Only an explicit new restore-v2 consent can align runtime
        // intent; capacity then accounts the historical deployed replica count
        // even before the runtime observer refreshes its cached counts.
        const now = await databaseNow(tx);
        if (Date.now() >= deadline || !live.leaseExpiresAt || live.leaseExpiresAt <= now ||
            !current.leaseExpiresAt || current.leaseExpiresAt <= now)
          return reject("RollbackReconciliationLeaseLost");
        const result = { deploymentId: id, version: deployment.version, deploymentStatus: "RolledBack",
          phase: "Completed", rollbackTargetVersion: target.version, reconciliationOnly: !restoration, restorationAuthorized: restoration, historicalRuntimeIntentRestored: restoreIntent };
        const next = await tx.appGroupDeployment.update({
          where: { id, status: "RollingBack", leaseOwner: owner, leaseExpiresAt: { gt: now } },
          data: { status: "RolledBack", phase: "Completed", completedAt: now,
            leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null },
        });
        if (restoreIntent) {
          for (const app of targetSnapshot.singleApps) {
            const changed = await tx.singleApp.updateMany({
              where: { id: app.id, appGroupId: deployment.appGroupId, name: app.name },
              data: { runtimeState: app.runtimeState === "Running" ? "Running" : "Stopped" },
            });
            if (changed.count !== 1) return reject("OrphanRuntimeIntentUnverified");
          }
        }
        await tx.appGroup.update({ where: { id: deployment.appGroupId },
          data: { currentDeploymentVersion: target.version, hasPendingChanges: true, status: "Ready", driftStatus: "InSync",
            ...(restoreIntent ? { runtimeState: targetSnapshot.appGroup.runtimeState === "Running" ? "Running" as const : "Stopped" as const } : {}) } });
        await tx.operation.update({
          where: { id, status: "RollingBack", leaseOwner: owner, attempt: operation.attempt, leaseExpiresAt: { gt: now } },
          data: { status: "RolledBack", phase: "Completed", result, completedAt: now,
            leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now, errorCode: null, errorMessage: null },
        });
        await this.createEvent(tx, id, { phase: DeploymentPhase.Completed, level: "Info",
          message: (restoration ? "Authorized restoration verified rollback to v" : "Inspection-only reconciliation verified rollback to v") + target.version + "; no GPU release" });
        await tx.operationEvent.create({ data: { operationId: id, phase: "Completed", level: "Info",
          event: "RollbackReconciliationCompleted", message: "Deployment and Operation reconciled atomically",
          details: { ...result, key: marker.key!, correlationId: deployment.correlationId } } });
        await tx.auditLogEntry.create({ data: { tenantId, tenantName: group.tenant.name,
          actor: "system", actorName: "Deployment Worker", action: restoration ? "appgroup.orphan.restoration.completed" : "appgroup.rollback.reconciliation.completed",
          resourceType: "AppGroup", resourceId: group.id, resourceName: group.name, result: "Success",
          correlationId: deployment.correlationId, changes: { ...result, requestedBy: marker.requestedBy! } } });
        const finishedAt = await databaseNow(tx);
        assertDeploymentExecutionNotAborted();
        if (Date.now() >= deadline || live.leaseExpiresAt <= finishedAt || current.leaseExpiresAt <= finishedAt)
          return reject("RollbackReconciliationLeaseLost");
        return mapAppGroupDeployment(next);
      }, { timeout: 240_000 });
    } catch (error) {
      // Unknown evidence is not RollbackFailed completion: preserve the active
      // deployment and its conservative reservations for a fresh authorized try.
      await this.prisma.$transaction(async tx => {
        const { now } = await lockOperation(tx);
        const released = await tx.appGroupDeployment.updateMany({
          where: { id, status: "RollingBack", phase: "RollingBack", leaseOwner: owner,
            leaseExpiresAt: { gt: now } },
          data: { leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null },
        });
        if (released.count === 1) await this.createEvent(tx, id, {
          phase: DeploymentPhase.RollingBack, level: "Warning",
          message: "Orphan recovery did not establish safe runtime state",
        });
      }).catch(() => undefined);
      if (mutationArmed && (error as { code?: string } | null)?.code !== "RollbackReconciliationLeaseLost")
        return reject("OrphanRestorationOutcomeUnknown");
      throw error;
    }
  }

  async claimDeploymentById(
    deploymentId: string,
    dto: ClaimDeploymentDto,
    operation?: OperationRecord,
  ) {
    const deployment = await this.prisma.$transaction(async (tx) => {
      if (operation && (operation.id !== deploymentId || operation.resourceId !== deploymentId ||
          operation.leaseOwner !== dto.workerId)) throw new ConflictException("Deployment Operation identity mismatch");
      const executionLease = await lockDeploymentExecution(tx, deploymentId, dto.workerId, { claiming: true });
      const now = executionLease.now;
      const current = await tx.appGroupDeployment.findUnique({
        where: { id: deploymentId },
      });
      if (!current) {
        throw new NotFoundException("Deployment not found");
      }

      if (
        current.status === DeploymentStatus.Succeeded ||
        current.status === DeploymentStatus.Failed ||
        current.status === DeploymentStatus.RolledBack ||
        current.status === DeploymentStatus.RollbackFailed
      ) {
        // An older version may have persisted the terminal deployment but not
        // its mirror. Reconcile only the exact persisted terminal row.
        if (current.leaseOwner !== null || current.leaseExpiresAt !== null)
          throw new ConflictException("Terminal deployment still has a lease");
        await finalizeDeploymentMirror(tx, executionLease, current);
        return current;
      }

      if (
        (current.leaseOwner !== dto.workerId && current.leaseExpiresAt !== null && current.leaseExpiresAt > now) ||
        (current.leaseOwner !== null && current.leaseExpiresAt === null)
      ) {
        throw Object.assign(
          new ConflictException("Deployment is leased by another worker"),
          { code: "DeploymentLeaseActive", retryable: true },
        );
      }

      const status =
        current.status === DeploymentStatus.Pending
          ? DeploymentStatus.Deploying
          : current.status;
      const claimed = await tx.appGroupDeployment.updateMany({
        where: {
          id: deploymentId, status: current.status, phase: current.phase,
          OR: [
            { leaseOwner: dto.workerId, leaseExpiresAt: { gt: now } },
            { leaseOwner: null, leaseExpiresAt: null },
            { leaseExpiresAt: { lte: now } },
          ],
        },
        data: {
          status,
          leaseOwner: dto.workerId,
          leaseExpiresAt: executionLease.expiresAt,
          heartbeatAt: now,
          startedAt: current.startedAt ?? now,
        },
      });
      if (claimed.count !== 1) {
        throw Object.assign(
          new ConflictException("Deployment is leased by another worker"),
          { code: "DeploymentLeaseActive", retryable: true },
        );
      }
      const next = await tx.appGroupDeployment.findUniqueOrThrow({
        where: { id: deploymentId },
      });

      await this.createEvent(tx, deploymentId, {
        phase: current.phase,
        level: "Info",
        message:
          current.status === DeploymentStatus.Pending
            ? `Deployment claimed through Operation by ${dto.workerId}`
            : `Deployment execution resumed through Operation by ${dto.workerId}`,
      });
      await assertExecutionLeaseCurrent(tx, executionLease);
      return next;
    });

    return mapAppGroupDeployment(deployment);
  }

  async heartbeatDeployment(deploymentId: string, dto: HeartbeatDeploymentDto) {
    return this.worker.heartbeatDeployment(deploymentId, dto);
  }

  async reconcileClaimedDeployment(deploymentId: string, workerId: string) {
    const deployment = await this.findClaimedDeployment(deploymentId, workerId);

    if (deployment.status === DeploymentStatus.RollingBack) {
      return this.recoverRollback(deployment);
    }

    switch (deployment.phase) {
      case DeploymentPhase.Validating:
      case DeploymentPhase.GeneratingStack:
      case DeploymentPhase.Cleanup:
      case DeploymentPhase.Completed:
        return mapAppGroupDeployment(deployment);
      case DeploymentPhase.PreparingArtifacts:
        await this.recordEvent(
          deployment.id, deployment.leaseOwner,
          deployment.phase,
          "Info",
          "Worker recovery is replaying idempotent artifact provisioning",
        );
        return this.workerInternals().provisionArtifacts(
          deployment.id,
          workerId,
        );
      case DeploymentPhase.ApplyingStack:
        return this.reconcileApplyingStack(deployment, workerId);
      case DeploymentPhase.WaitingForRollout:
        return this.reconcileWaitingForRollout(deployment, workerId);
      case DeploymentPhase.RollingBack:
        throw new ConflictException(
          "Deploying deployment cannot be in RollingBack phase",
        );
    }
  }

  private async reconcileApplyingStack(
    deployment: AppGroupDeployment,
    workerId: string,
  ) {
    const snapshot = this.parseSnapshot(deployment.stackConfig);
    const observed = await this.inspectDeploymentRuntime(deployment, snapshot);

    if (observed === null) {
      return this.deferRecovery(
        deployment,
        "Docker Swarm state could not be inspected before resuming stack apply",
      );
    }

    if (observed === "InSync") {
      await this.recordEvent(
        deployment.id, deployment.leaseOwner,
        DeploymentPhase.ApplyingStack,
        "Info",
        "Worker recovery found the desired stack already applied; skipping duplicate docker stack deploy",
      );
      return mapAppGroupDeployment(deployment);
    }

    await this.recordEvent(
      deployment.id, deployment.leaseOwner,
      DeploymentPhase.ApplyingStack,
      "Warning",
      "Worker recovery observed an incomplete stack apply; reconciling desired stack after inspection",
    );
    return this.workerInternals().applyRenderedStack(
      deployment.id,
      workerId,
    );
  }

  private async reconcileWaitingForRollout(
    deployment: AppGroupDeployment,
    workerId: string,
  ) {
    const snapshot = this.parseSnapshot(deployment.stackConfig);
    const observed = await this.inspectDeploymentRuntime(deployment, snapshot);

    if (observed === null) {
      return this.deferRecovery(
        deployment,
        "Docker Swarm state could not be inspected before resuming rollout",
      );
    }

    if (observed !== "InSync") {
      await this.recordEvent(
        deployment.id, deployment.leaseOwner,
        DeploymentPhase.WaitingForRollout,
        "Warning",
        "Worker recovery observed runtime drift during rollout; reconciling desired stack after inspection",
      );
      const applied = await this.workerInternals().applyRenderedStack(
        deployment.id,
        workerId,
      );

      if (this.isTerminalStatus(applied.status)) {
        return applied;
      }
    } else {
      await this.recordEvent(
        deployment.id, deployment.leaseOwner,
        DeploymentPhase.WaitingForRollout,
        "Info",
        "Worker recovery found the desired stack present; resuming rollout observation without duplicate apply",
      );
    }

    return this.workerInternals().waitForRollout(deployment.id, workerId);
  }

  private async recoverRollback(deployment: AppGroupDeployment) {
    if (deployment.rollbackTargetVersion === null) {
      return this.markRollbackFailed(
        deployment,
        "Rollback target version is missing during worker recovery",
      );
    }

    const rollbackTarget = await this.prisma.appGroupDeployment.findFirst({
      where: {
        appGroupId: deployment.appGroupId,
        version: deployment.rollbackTargetVersion,
        status: DeploymentStatus.Succeeded,
        stackConfig: { not: null },
      },
    });

    if (!rollbackTarget?.stackConfig) {
      return this.markRollbackFailed(
        deployment,
        `Rollback target v${deployment.rollbackTargetVersion} is unavailable during worker recovery`,
      );
    }

    const target = rollbackTarget as RollbackTarget;
    const failedSnapshot = this.parseSnapshot(deployment.stackConfig);
    const rollbackSnapshot = this.parseSnapshot(target.stackConfig);
    const observed = await this.inspectDeploymentRuntime(target, rollbackSnapshot);

    if (observed === null) {
      return this.deferRecovery(
        deployment,
        "Docker Swarm state could not be inspected before resuming rollback",
      );
    }

    const stackName = this.stackName(deployment.appGroupId);

    if (observed !== "InSync") {
      await this.recordEvent(
        deployment.id, deployment.leaseOwner,
        DeploymentPhase.RollingBack,
        "Warning",
        `Worker recovery observed an incomplete rollback to v${target.version}; reconciling rollback target after inspection`,
      );
      const artifact = await this.workerInternals().ensureDeploymentArtifact(target.id, { deploymentId: deployment.id, owner: deployment.leaseOwner! });
      const applyResult = await this.worker.applyDeploymentArtifactWithRegistryAuth(
        target.stackConfig,
        {
          stackName,
          renderedStack: artifact.renderedStack,
          artifactSha256: artifact.sha256,
          appGroupId: deployment.appGroupId,
          beforeApply: async () => { await this.worker.assertLiveExecutionLease(deployment.id, deployment.leaseOwner!); },
        },
      );

      if (applyResult.exitCode !== 0) {
        return this.markRollbackFailed(
          deployment,
          `Rollback stack deploy failed\n${applyResult.command}\n${
            applyResult.stderr ||
            applyResult.stdout ||
            `Exit code ${applyResult.exitCode}`
          }`,
        );
      }
    } else {
      await this.recordEvent(
        deployment.id, deployment.leaseOwner,
        DeploymentPhase.RollingBack,
        "Info",
        `Worker recovery found rollback target v${target.version} already applied; skipping duplicate stack deploy`,
      );
    }

    const rolloutResult = await this.stackRollout.waitForRollout({
      stackName,
      expectedServices: this.expectedRuntimeServices(
        stackName,
        rollbackSnapshot,
      ).map((service) => ({
        name: service.name,
        desiredReplicas: service.desiredReplicas,
      })),
    });

    if (!rolloutResult.success) {
      return this.deferRecovery(
        deployment,
        `${rolloutResult.message}\n${rolloutResult.details}`,
      );
    }

    return this.completeRollback(
      deployment,
      failedSnapshot,
      target,
      rollbackSnapshot,
      rolloutResult,
    );
  }

  private async findClaimedDeployment(deploymentId: string, workerId: string) {
    const deployment = await this.prisma.appGroupDeployment.findUnique({
      where: { id: deploymentId },
    });

    if (!deployment) {
      throw new NotFoundException("Deployment not found");
    }

    if (
      deployment.status !== DeploymentStatus.Deploying &&
      deployment.status !== DeploymentStatus.RollingBack
    ) {
      throw new ConflictException(
        `Deployment is not recoverable: ${deployment.status}`,
      );
    }

    if (deployment.leaseOwner !== workerId || !deployment.leaseExpiresAt || deployment.leaseExpiresAt <= new Date()) {
      throw new ConflictException("Deployment is leased by another worker");
    }

    await this.prisma.$transaction(async tx => { await lockDeploymentExecution(tx, deploymentId, workerId); });
    return deployment;
  }

  private async inspectDeploymentRuntime(
    deployment: Pick<AppGroupDeployment, "appGroupId">,
    snapshot: RecoverySnapshot,
  ) {
    const stackName = this.stackName(deployment.appGroupId);
    const expected = this.expectedRuntimeServices(stackName, snapshot);
    const observed = await this.stackRuntime.inspectStackServices(stackName);

    if (observed === null) {
      return null;
    }

    return deriveAppGroupDriftStatus(expected, observed);
  }

  private expectedRuntimeServices(
    stackName: string,
    snapshot: RecoverySnapshot,
  ): ExpectedRuntimeService[] {
    return snapshot.singleApps.map((singleApp) => ({
      name: `${stackName}_${this.serviceName(singleApp.name)}`,
      image: singleApp.image,
      desiredReplicas: this.effectiveReplicas(snapshot, singleApp),
    }));
  }

  private async deferRecovery(deployment: AppGroupDeployment, message: string) {
    await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deployment.id, deployment.leaseOwner);
      const released = await tx.appGroupDeployment.updateMany({
        where: {
          id: deployment.id,
          status: deployment.status,
          leaseOwner: deployment.leaseOwner,
          leaseExpiresAt: { gt: executionLease.now },
        },
        data: {
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      if (released.count === 1) {
        await this.createEvent(tx, deployment.id, {
          phase: deployment.phase,
          level: "Warning",
          message: `Worker recovery deferred: ${message}`,
        });
      }
      await assertExecutionLeaseCurrent(tx, executionLease);
    });

    return null;
  }

  private async completeRollback(
    deployment: AppGroupDeployment,
    failedSnapshot: RecoverySnapshot,
    rollbackTarget: RollbackTarget,
    rollbackSnapshot: RecoverySnapshot,
    rolloutResult: { message: string; details: string },
  ) {
    const rolledBack = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deployment.id, deployment.leaseOwner);

      const next = await tx.appGroupDeployment.update({
        where: { id: deployment.id, status: DeploymentStatus.RollingBack, leaseOwner: deployment.leaseOwner, leaseExpiresAt: { gt: executionLease.now } },
        data: {
          status: DeploymentStatus.RolledBack,
          phase: DeploymentPhase.Completed,
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      await tx.appGroup.update({
        where: { id: deployment.appGroupId },
        data: {
          currentDeploymentVersion: rollbackTarget.version,
          hasPendingChanges: true,
        },
      });

      await this.createEvent(tx, deployment.id, {
        phase: DeploymentPhase.Completed,
        level: "Info",
        message: this.truncate(
          `Worker recovery completed rollback to deployment v${rollbackTarget.version}\n${rolloutResult.message}\n${rolloutResult.details}`,
          2000,
        ),
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(rolledBack);
  }

  private async markRollbackFailed(
    deployment: AppGroupDeployment,
    message: string,
  ) {
    const failed = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deployment.id, deployment.leaseOwner);
      const next = await tx.appGroupDeployment.update({
        where: { id: deployment.id, status: DeploymentStatus.RollingBack, leaseOwner: deployment.leaseOwner, leaseExpiresAt: { gt: executionLease.now } },
        data: {
          status: DeploymentStatus.RollbackFailed,
          phase: DeploymentPhase.Completed,
          errorCode: "RollbackFailed",
          errorMessage: this.truncate(message, 2000),
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
          appGroup: {
            update: {
              status: "Error",
              driftStatus: "Unknown",
            },
          },
        },
      });

      await this.createEvent(tx, deployment.id, {
        phase: DeploymentPhase.Completed,
        level: "Error",
        message: this.truncate(
          `Rollback to deployment v${deployment.rollbackTargetVersion ?? "unknown"} failed during worker recovery\n${message}`,
          2000,
        ),
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(failed);
  }

  private recordEvent(
    deploymentId: string,
    owner: string | null,
    phase: DeploymentPhase,
    level: "Info" | "Warning" | "Error",
    message: string,
  ) {
    return this.prisma.$transaction(async tx => {
      const lease = await lockDeploymentExecution(tx, deploymentId, owner);
      const event = await this.createEvent(tx, deploymentId, { phase, level, message });
      await assertExecutionLeaseCurrent(tx, lease);
      return event;
    });
  }

  private createEvent(
    tx: Prisma.TransactionClient,
    deploymentId: string,
    event: {
      phase: DeploymentPhase;
      level: "Info" | "Warning" | "Error";
      message: string;
    },
  ) {
    return tx.deploymentEvent.create({
      data: {
        deploymentId,
        phase: event.phase,
        level: event.level,
        message: this.truncate(event.message, 2000),
      },
    });
  }

  private workerInternals() {
    return this.worker as unknown as RecoveryWorkerInternals;
  }

  private parseSnapshot(stackConfig: string | null) {
    if (!stackConfig) {
      throw new ConflictException("Deployment has no stack config");
    }

    return JSON.parse(stackConfig) as RecoverySnapshot;
  }

  private effectiveReplicas(
    snapshot: RecoverySnapshot,
    singleApp: RecoverySnapshot["singleApps"][number],
  ) {
    if (
      snapshot.appGroup.runtimeState !== "Running" ||
      singleApp.runtimeState !== "Running"
    ) {
      return 0;
    }

    return singleApp.desiredReplicas;
  }

  private isTerminalStatus(status: DeploymentStatus) {
    return (
      status === DeploymentStatus.Succeeded ||
      status === DeploymentStatus.Failed ||
      status === DeploymentStatus.RolledBack ||
      status === DeploymentStatus.RollbackFailed
    );
  }

  private stackName(appGroupId: string) {
    return `rp_${appGroupId.replaceAll("-", "_")}`;
  }

  private serviceName(name: string) {
    return name.replaceAll("-", "_");
  }

  private truncate(value: string, maxLength: number) {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
  }
}
