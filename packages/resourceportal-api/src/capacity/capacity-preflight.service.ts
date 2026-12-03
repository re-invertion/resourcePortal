import { Injectable, Optional } from "@nestjs/common";
import {
  DeploymentPhase,
  DeploymentStatus,
  Prisma,
} from "@prisma/client";
import {
  projectedCapacityFits,
  snapshotDemand,
  type CapacityDemand,
  type CapacitySnapshotSingleApp,
} from "./capacity.logic";
import { CapacityPolicyService } from "./capacity-policy.service";
import { CapacityTelemetryService } from "./capacity-telemetry.service";

const CAPACITY_LOCK_NAMESPACE = "resourceportal:capacity:swarm";
const SWARM_CLUSTER_SINGLETON_ID = "00000000-0000-0000-0000-000000000013";

const POSSIBLY_APPLIED_PHASES: DeploymentPhase[] = [DeploymentPhase.ApplyingStack, DeploymentPhase.WaitingForRollout, DeploymentPhase.RollingBack, DeploymentPhase.Cleanup, DeploymentPhase.Completed];

const ADMITTED_PHASES = new Set<DeploymentPhase>([
  DeploymentPhase.PreparingArtifacts,
  DeploymentPhase.GeneratingStack,
  DeploymentPhase.ApplyingStack,
  DeploymentPhase.WaitingForRollout,
  DeploymentPhase.Cleanup,
  DeploymentPhase.RollingBack,
]);

export type CapacityErrorCode =
  | "InsufficientCapacity"
  | "PlatformUnavailable";

export type CapacityDeploymentSnapshot = {
  appGroup: {
    id: string;
    tenantId: string;
    runtimeState: string;
  };
  rollbackSnapshot?: CapacityDeploymentSnapshot;
  singleApps: Array<
    CapacitySnapshotSingleApp & {
      id?: string;
      name?: string;
      volumes: Array<{ volumeId: string }>;
      updatePolicy?: { order?: unknown; parallelism?: unknown };
    }
  >;
};

export type CapacityAdmissionResult =
  | {
      success: true;
      demand: CapacityDemand;
      occupied: CapacityDemand;
      supply: CapacityDemand;
    }
  | {
      success: false;
      errorCode: CapacityErrorCode;
      message: string;
    };

type PlatformCapacityRow = {
  health: string;
  availableCpuNano: bigint;
  availableMemoryBytes: bigint;
  schedulableNodeCount: bigint;
  schedulableNodeIds: string[];
};

type DeploymentReservationRow = {
  appGroupId: string;
  version: number;
  status: DeploymentStatus;
  phase: DeploymentPhase;
  rollbackTargetVersion?: number | null;
  stackConfig: string | null;
};

type RuntimeDemandOverride = {
  appGroupRuntimeState?: string;
  singleAppId?: string;
  singleAppRuntimeState?: string;
};

@Injectable()
export class CapacityPreflightService {
  constructor(
    @Optional() private readonly telemetry?: CapacityTelemetryService,
    @Optional() private readonly policy?: CapacityPolicyService,
  ) {}

  async hybridBudget(tx: Prisma.TransactionClient) {
    if (!this.telemetry) return null;
    const platform = await this.availablePlatformSupply(tx);
    if (!platform.success) return null;
    const [runningApps, inFlightSnapshots] = await Promise.all([
      this.currentRunningApps(tx),
      this.inFlightSnapshots(tx),
    ]);
    if (!inFlightSnapshots) return null;
    const result = await this.telemetry.evaluateAdmission({
      snapshot: { appGroup: { id: "", tenantId: "", runtimeState: "Stopped" }, singleApps: [] },
      runningApps,
      inFlightSnapshots,
      schedulableNodeIds: platform.schedulableNodeIds,
    });
    if (!result.usable) return null;
    return {
      deployableHeadroomBytes: (result.decision.deployableHeadroomBytes ?? 0n).toString(),
      predictedExistingGrowthBytes: result.decision.predictedExistingGrowthBytes.toString(),
      inFlightPredictedBytes: result.decision.inFlightPredictedBytes.toString(),
      allowed: result.decision.allowed,
      reason: result.decision.reason,
    };
  }

  async admitDeployment(
    tx: Prisma.TransactionClient,
    snapshot: CapacityDeploymentSnapshot,
  ): Promise<CapacityAdmissionResult> {
    await this.lockRuntimeMutation(tx);

    const platformResult = await this.availablePlatformSupply(tx);
    if (!platformResult.success) {
      return platformResult;
    }

    const storageFailure = await this.validateStorageBackends(tx, snapshot);
    if (storageFailure) {
      return storageFailure;
    }

    const occupiedResult = await this.occupiedCapacity(tx, snapshot.appGroup.id);
    if (!occupiedResult.success) {
      return occupiedResult;
    }

    const candidateDemand = snapshotDemand(snapshot);
    const previous = await tx.appGroupDeployment.findFirst({
      where: { appGroupId: snapshot.appGroup.id, status: DeploymentStatus.Succeeded },
      orderBy: { version: "desc" },
      select: { stackConfig: true },
    });
    let peakDemand = candidateDemand;
    let rollbackSnapshot: CapacityDeploymentSnapshot | undefined;
    if (previous) {
      const deployed = this.parseSnapshot(previous.stackConfig);
      if (!deployed || deployed.appGroup.id !== snapshot.appGroup.id ||
          deployed.appGroup.tenantId !== snapshot.appGroup.tenantId) {
        return this.platformUnavailable("Cannot account preceding deployment capacity");
      }
      rollbackSnapshot = deployed;
      const liveByApp = await this.runtimeDemandByApp(tx, deployed);
      const live = this.sumDemand(liveByApp);
      const restored = snapshotDemand(deployed);
      const old = { cpuNano: live.cpuNano > restored.cpuNano ? live.cpuNano : restored.cpuNano, memoryBytes: live.memoryBytes > restored.memoryBytes ? live.memoryBytes : restored.memoryBytes };
      peakDemand = this.rolloutReservation(snapshot, candidateDemand, deployed, old, liveByApp);
    }
    return this.fitAdmission(
      tx,
      snapshot,
      platformResult.supply,
      occupiedResult.occupied,
      peakDemand,
      platformResult.schedulableNodeIds,
      false,
      rollbackSnapshot,
    );
  }

  async admitRuntimeStart(
    tx: Prisma.TransactionClient,
    input: { appGroupId: string; singleAppId?: string },
  ): Promise<CapacityAdmissionResult> {
    await this.lockRuntimeMutation(tx);

    const deployment = await tx.appGroupDeployment.findFirst({
      where: {
        appGroupId: input.appGroupId,
        status: DeploymentStatus.Succeeded,
      },
      orderBy: { version: "desc" },
      select: { stackConfig: true },
    });

    if (deployment && !deployment.stackConfig) return this.platformUnavailable("Cannot account committed runtime capacity");
    if (!deployment) {
      const unresolved = await this.inFlightSnapshots(tx);
      if (!unresolved || unresolved.some(item => item.appGroup.id === input.appGroupId)) {
        return this.platformUnavailable("Cannot start runtime with unresolved deployment capacity");
      }
      return {
        success: true,
        demand: { cpuNano: 0n, memoryBytes: 0n },
        occupied: { cpuNano: 0n, memoryBytes: 0n },
        supply: { cpuNano: 0n, memoryBytes: 0n },
      };
    }

    const snapshot = this.parseSnapshot(deployment.stackConfig);
    if (!snapshot) {
      return this.platformUnavailable(
        `Cannot account deployment capacity for AppGroup ${input.appGroupId}`,
      );
    }

    const runtimeOverride: RuntimeDemandOverride = {
      appGroupRuntimeState: input.singleAppId ? undefined : "Running",
      singleAppId: input.singleAppId,
      singleAppRuntimeState: input.singleAppId ? "Running" : undefined,
    };
    const demand = await this.succeededRuntimeDemand(
      tx,
      snapshot,
      runtimeOverride,
    );
    const admissionSnapshot = await this.runtimeStartAdmissionSnapshot(
      tx,
      snapshot,
      runtimeOverride,
    );
    if (demand.cpuNano === 0n && demand.memoryBytes === 0n) {
      return {
        success: true,
        demand,
        occupied: { cpuNano: 0n, memoryBytes: 0n },
        supply: { cpuNano: 0n, memoryBytes: 0n },
      };
    }

    const platformResult = await this.availablePlatformSupply(tx);
    if (!platformResult.success) {
      return platformResult;
    }

    const storageFailure = await this.validateStorageBackends(tx, snapshot);
    if (storageFailure) {
      return storageFailure;
    }

    const occupiedResult = await this.occupiedCapacity(tx, input.appGroupId);
    if (!occupiedResult.success) {
      return occupiedResult;
    }

    return this.fitAdmission(
      tx,
      admissionSnapshot,
      platformResult.supply,
      occupiedResult.occupied,
      demand,
      platformResult.schedulableNodeIds,
      true,
    );
  }

  async lockRuntimeMutation(tx: Prisma.TransactionClient) {
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${CAPACITY_LOCK_NAMESPACE}, 0)) IS NULL AS "locked"`,
    );
  }

  private async availablePlatformSupply(
    tx: Prisma.TransactionClient,
  ): Promise<
    | {
        success: true;
        supply: CapacityDemand;
        schedulableNodeIds: string[];
      }
    | { success: false; errorCode: "PlatformUnavailable"; message: string }
  > {
    const platform = await this.platformCapacity(tx);
    if (!platform) {
      return this.platformUnavailable(
        "Docker Swarm infrastructure has not been reconciled",
      );
    }
    if (platform.health === "Unknown" || platform.health === "Unhealthy") {
      return this.platformUnavailable(
        `Docker Swarm health is ${platform.health}`,
      );
    }
    if (platform.schedulableNodeCount < 1n) {
      return this.platformUnavailable(
        "Docker Swarm has no schedulable Remote Location",
      );
    }
    if (
      BigInt(platform.schedulableNodeIds.length) !==
        platform.schedulableNodeCount ||
      new Set(platform.schedulableNodeIds).size !==
        platform.schedulableNodeIds.length
    ) {
      return this.platformUnavailable(
        "Docker Swarm schedulable node identity inventory is inconsistent",
      );
    }

    return {
      success: true,
      supply: {
        cpuNano: platform.availableCpuNano,
        memoryBytes: platform.availableMemoryBytes,
      },
      schedulableNodeIds: platform.schedulableNodeIds,
    };
  }

  private async fitAdmission(
    tx: Prisma.TransactionClient,
    snapshot: CapacityDeploymentSnapshot,
    supply: CapacityDemand,
    occupied: CapacityDemand,
    demand: CapacityDemand,
    schedulableNodeIds: string[],
    runtimeStart = false,
    rollbackSnapshot?: CapacityDeploymentSnapshot,
  ): Promise<CapacityAdmissionResult> {
    const fit = projectedCapacityFits(supply, occupied, demand);

    // CPU remains strict in every mode. Hybrid only changes how physical RAM
    // safety is evaluated; it never relaxes CPU or GPU/quota protections.
    if (!fit.fits && fit.resource === "cpu") {
      return this.strictCapacityFailure(fit.resource, supply, occupied, demand);
    }

    let configuredMode = this.policy?.current().mode;
    // A cached Unlimited mode must not outlive a persisted policy change made by
    // another API process. Refresh before honouring the RAM bypass.
    if (configuredMode === "Unlimited" && this.telemetry) {
      await this.telemetry.restorePolicy();
      configuredMode = this.policy?.current().mode;
    }
    // Unlimited disables platform RAM admission entirely. CPU, storage, Swarm
    // health and tenant quotas remain enforced by their own checks.
    if (configuredMode === "Unlimited") {
      return { success: true, demand, occupied, supply };
    }

    let strictFallbackReason: string | undefined;
    if (configuredMode === "Hybrid" && !this.telemetry) {
      strictFallbackReason = "TelemetryServiceUnavailable";
    }
    if (configuredMode === "Hybrid" && this.telemetry) {
      const [runningApps, inFlightSnapshots] = await Promise.all([
        this.currentRunningApps(tx),
        this.inFlightSnapshots(tx),
      ]);
      if (!inFlightSnapshots) return this.platformUnavailable("Cannot account active deployment capacity");
      const hybrid = await this.telemetry.evaluateAdmission({
        snapshot,
        runningApps,
        inFlightSnapshots,
        schedulableNodeIds,
        runtimeStart,
        rollbackSnapshot,
      });
      if (hybrid.usable) {
        if (hybrid.decision.allowed) {
          return { success: true, demand, occupied, supply };
        }
        const d = hybrid.decision;
        return {
          success: false,
          errorCode: "InsufficientCapacity",
          message:
            "Insufficient platform memory capacity in Hybrid mode (" +
            "reason=" + d.reason +
            ", memAvailable=" + d.nodeMemoryAvailableBytes + " bytes" +
            ", predictedExistingGrowth=" + d.predictedExistingGrowthBytes + " bytes" +
            ", requestedPredicted=" + d.requestedPredictedBytes + " bytes" +
            ", inFlightPredicted=" + d.inFlightPredictedBytes + " bytes" +
            ", safetyReserve=" + d.safetyReserveBytes + " bytes" +
            ", remainingAfterAdmission=" + d.remainingAfterAdmissionBytes + " bytes)",
        };
      }
      // No guessing: missing/stale/incomplete Hybrid telemetry falls back to
      // declared reservations. Preserve an allow-listed explanation for the
      // operator instead of presenting this as normal Strict policy.
      strictFallbackReason = this.hybridFallbackReason(hybrid.reason);
    }

    if (fit.fits) {
      return { success: true, demand, occupied, supply };
    }
    return this.strictCapacityFailure(
      fit.resource,
      supply,
      occupied,
      demand,
      strictFallbackReason,
      strictFallbackReason
        ? await this.tenantReservationBreakdown(snapshot, rollbackSnapshot, demand)
        : undefined,
    );
  }

  private async tenantReservationBreakdown(
    snapshot: CapacityDeploymentSnapshot,
    rollbackSnapshot: CapacityDeploymentSnapshot | undefined,
    demand: CapacityDemand,
  ): Promise<{
    candidateBytes: bigint;
    previousBytes: bigint;
    overlapBytes: bigint;
    telemetryAgeMs: number | null;
  }> {
    const candidateBytes = snapshotDemand(snapshot).memoryBytes;
    const previousBytes = rollbackSnapshot
      ? snapshotDemand(rollbackSnapshot).memoryBytes
      : 0n;
    const steady = candidateBytes > previousBytes ? candidateBytes : previousBytes;
    const overlapBytes = demand.memoryBytes > steady
      ? demand.memoryBytes - steady
      : 0n;
    let telemetryAgeMs: number | null = null;
    if (this.telemetry) {
      try {
        const diagnostics = await this.telemetry.diagnostics();
        const successAt = diagnostics.telemetryState?.lastSuccessAt;
        telemetryAgeMs = successAt ? Date.now() - successAt.getTime() : null;
      } catch {
        telemetryAgeMs = null;
      }
    }
    return { candidateBytes, previousBytes, overlapBytes, telemetryAgeMs };
  }

  private hybridFallbackReason(reason: string): string {
    // Do not echo unchecked telemetry text or resource identifiers in a
    // tenant-visible admission error. Reasons come from fixed internal states.
    if (reason === "fresh worker-published Hybrid admission telemetry is unavailable") return "WorkerTelemetryUnavailableOrStale";
    if (reason === "authenticated fresh per-node telemetry does not cover every schedulable Swarm node") return "IncompleteNodeCoverage";
    if (reason === "schedulable Swarm node identity inventory is invalid") return "InvalidNodeInventory";
    if (reason === "node capacity decision is unavailable") return "NodeDecisionUnavailable";
    if (reason === "capacity mode is Strict") return "EffectivePolicyStrict";
    if (reason === "capacity mode is Unlimited") return "EffectivePolicyUnlimited";
    return "HybridEvidenceUnavailable";
  }

  private strictCapacityFailure(
    resource: "cpu" | "memory",
    supply: CapacityDemand,
    occupied: CapacityDemand,
    demand: CapacityDemand,
    strictFallbackReason?: string,
    reservationBreakdown?: {
      candidateBytes: bigint;
      previousBytes: bigint;
      overlapBytes: bigint;
      telemetryAgeMs: number | null;
    },
  ): CapacityAdmissionResult {
    const field = resource === "cpu" ? "cpuNano" : "memoryBytes";
    const unit = resource === "cpu" ? "NanoCPU" : "bytes";
    const available = supply[field] > occupied[field]
      ? supply[field] - occupied[field]
      : 0n;
    let message =
      "Insufficient platform " + resource +
      " capacity (requested=" + demand[field] + " " + unit +
      ", reserved=" + occupied[field] + " " + unit +
      ", allocatable=" + supply[field] + " " + unit +
      ", unreserved=" + available + " " + unit + ")";
    if (resource === "memory" && strictFallbackReason) {
      message +=
        " [admissionMode=StrictFallback, reason=" + strictFallbackReason +
        "; Hybrid telemetry cannot be used; retry after worker telemetry recovers";
      if (reservationBreakdown) {
        message +=
          ", reservationBreakdown=[candidateBytes=" + reservationBreakdown.candidateBytes +
          ", previousBytes=" + reservationBreakdown.previousBytes +
          ", overlapBytes=" + reservationBreakdown.overlapBytes +
          ", telemetryAgeMs=" + (reservationBreakdown.telemetryAgeMs ?? "unknown") + "]";
      }
      message += "]";
    }
    return { success: false, errorCode: "InsufficientCapacity", message };
  }

  private async runtimeStartAdmissionSnapshot(
    tx: Prisma.TransactionClient,
    snapshot: CapacityDeploymentSnapshot,
    override: RuntimeDemandOverride,
  ): Promise<CapacityDeploymentSnapshot> {
    const singleAppIds = snapshot.singleApps
      .map((singleApp) => singleApp.id)
      .filter((id): id is string => typeof id === "string");
    if (singleAppIds.length !== snapshot.singleApps.length) {
      return {
        ...snapshot,
        appGroup: {
          ...snapshot.appGroup,
          runtimeState:
            override.appGroupRuntimeState ?? snapshot.appGroup.runtimeState,
        },
        singleApps: snapshot.singleApps.map((singleApp) => ({
          ...singleApp,
          runtimeState:
            override.singleAppId === singleApp.id
              ? (override.singleAppRuntimeState ?? singleApp.runtimeState)
              : singleApp.runtimeState,
        })),
      };
    }

    const [appGroup, currentSingleApps] = await Promise.all([
      tx.appGroup.findUnique({
        where: { id: snapshot.appGroup.id },
        select: { runtimeState: true },
      }),
      tx.singleApp.findMany({
        where: {
          appGroupId: snapshot.appGroup.id,
          id: { in: singleAppIds },
        },
        select: {
          id: true,
          runtimeState: true,
          actualReplicas: true,
        },
      }),
    ]);
    const currentById = new Map(
      currentSingleApps.map((singleApp) => [singleApp.id, singleApp]),
    );
    const appGroupRuntimeState =
      override.appGroupRuntimeState ??
      appGroup?.runtimeState ??
      snapshot.appGroup.runtimeState;

    return {
      ...snapshot,
      appGroup: {
        ...snapshot.appGroup,
        runtimeState: appGroupRuntimeState,
      },
      singleApps: snapshot.singleApps.map((singleApp) => {
        const current = singleApp.id
          ? currentById.get(singleApp.id)
          : undefined;
        const runtimeState =
          override.singleAppId === singleApp.id
            ? (override.singleAppRuntimeState ??
              current?.runtimeState ??
              singleApp.runtimeState)
            : (current?.runtimeState ?? singleApp.runtimeState);
        const observedReplicas = Math.max(
          0,
          current?.actualReplicas ?? 0,
        );
        const deployedReplicas = Math.max(0, singleApp.desiredReplicas);
        const runnable =
          appGroupRuntimeState === "Running" && runtimeState === "Running";
        return {
          ...singleApp,
          runtimeState: runnable ? "Running" : "Stopped",
          desiredReplicas: runnable
            ? Math.max(deployedReplicas, observedReplicas)
            : observedReplicas,
        };
      }),
    };
  }

  private async currentRunningApps(
    tx: Prisma.TransactionClient,
  ): Promise<Array<{ appId: string; hardLimitBytes: bigint; replicas: number; serviceName?: string; reverseStopFirst?: boolean; generation?: string }>> {
    const rows = await tx.singleApp.findMany({
      where: {
        OR: [
          { runtimeState: "Running", pendingDeletion: false, appGroup: { runtimeState: "Running" } },
          { actualReplicas: { gt: 0 } },
        ],
      },
      select: {
        id: true,
        appGroupId: true,
        memoryBytes: true,
        desiredReplicas: true,
        actualReplicas: true,
        runtimeState: true,
        pendingDeletion: true,
        appGroup: { select: { runtimeState: true } },
      },
    });
    if (rows.length === 0) return [];

    const appGroupIds = [...new Set(rows.map((item) => item.appGroupId))];
    const deployments = await tx.appGroupDeployment.findMany({
      where: {
        appGroupId: { in: appGroupIds },
        status: { in: [DeploymentStatus.Succeeded, DeploymentStatus.RolledBack] },
      },
      orderBy: { version: "desc" },
      select: {
        appGroupId: true,
        version: true,
        completedAt: true,
        status: true,
        rollbackTargetVersion: true,
        stackConfig: true,
      },
    });
    const latestSeen = new Set<string>();
    const deployedByApp = new Map<
      string,
      { replicas: number; memoryBytes: bigint; serviceName?: string; reverseStopFirst?: boolean; generation?: string }
    >();
    for (const deployment of deployments) {
      if (latestSeen.has(deployment.appGroupId)) continue;
      latestSeen.add(deployment.appGroupId);
      const artifact = deployment.status === DeploymentStatus.RolledBack
        ? deployments.find(row => row.appGroupId === deployment.appGroupId && row.version === deployment.rollbackTargetVersion && row.status === DeploymentStatus.Succeeded)
        : deployment;
      const parsed = this.parseSnapshot(artifact?.stackConfig ?? null);
      if (!parsed) continue;
      for (const singleApp of parsed.singleApps) {
        if (!singleApp.id) continue;
        try {
          deployedByApp.set(singleApp.id, {
            replicas: Math.max(0, singleApp.desiredReplicas),
            memoryBytes: BigInt(singleApp.resources.memoryBytes),
            serviceName: singleApp.name,
            reverseStopFirst: singleApp.updatePolicy?.order === "stop-first",
            generation: deployment.completedAt ? `${deployment.appGroupId}:${deployment.version}:${deployment.completedAt.toISOString()}` : undefined,
          });
        } catch {
          // Fall back to the current row below. Admission remains conservative.
        }
      }
    }

    return rows.flatMap((item) => {
      const deployed = deployedByApp.get(item.id);
      const running = item.runtimeState === "Running" &&
        !item.pendingDeletion && item.appGroup.runtimeState === "Running";
      const replicas = Math.max(
        0,
        item.actualReplicas,
        running ? (deployed?.replicas ?? item.desiredReplicas) : 0,
      );
      if (replicas <= 0) return [];
      const memoryBytes = deployed?.memoryBytes ?? item.memoryBytes;
      return [{
        appId: item.id,
        hardLimitBytes: memoryBytes * BigInt(replicas),
        replicas,
        serviceName: deployed?.serviceName,
        reverseStopFirst: deployed?.reverseStopFirst,
        generation: deployed?.generation,
      }];
    });
  }

  /** A verified empty first-deployment runtime is a capacity boundary, not a
   * successful deployment. An error string alone is not authoritative: require
   * the exact atomic Operation mirror and reconciliation input/result. */
  private async verifiedAbsenceBoundaries(tx: Prisma.TransactionClient, rows: Array<{
    id: string; appGroupId: string; version: number; status: DeploymentStatus;
    phase: DeploymentPhase; errorCode: string | null; correlationId: string;
    leaseOwner: string | null; leaseExpiresAt: Date | null; rollbackTargetVersion: number | null;
    appGroup: { tenantId: string };
  }>) {
    const candidates = rows.filter(row => row.status === DeploymentStatus.Failed &&
      row.phase === DeploymentPhase.Completed && row.errorCode === "OrphanRuntimeAbsentVerified" &&
      row.leaseOwner === null && row.leaseExpiresAt === null && row.rollbackTargetVersion === null);
    const result = new Map<string, number>();
    if (!candidates.length) return result;
    const mirrors = await tx.operation.findMany({
      where: { id: { in: candidates.map(row => row.id) }, status: "Failed", phase: "Completed",
        resourceType: "AppGroupDeployment", type: { in: ["APP_GROUP_DEPLOY", "APP_GROUP_ROLLBACK"] },
        errorCode: "OrphanRuntimeAbsentVerified", leaseOwner: null, leaseExpiresAt: null },
      select: { id: true, tenantId: true, resourceId: true, input: true, result: true },
    });
    for (const candidate of candidates) {
      const mirror = mirrors.find(row => row.id === candidate.id && row.resourceId === candidate.id &&
        row.tenantId === candidate.appGroup.tenantId);
      const input = mirror?.input as Record<string, unknown> | null;
      const marker = input?.rollbackReconciliation as Record<string, unknown> | undefined;
      const proof = mirror?.result as Record<string, unknown> | null;
      if (!input || input.deploymentId !== candidate.id || input.appGroupId !== candidate.appGroupId ||
          input.version !== candidate.version || input.correlationId !== candidate.correlationId ||
          (marker?.protocol !== "inspection-v1" && marker?.protocol !== "restore-v1" && marker?.protocol !== "restore-v2") || marker.mode !== "runtime-absent" ||
          marker.targetId !== null || marker.targetVersion !== null ||
          proof?.deploymentId !== candidate.id || proof.version !== candidate.version ||
          proof.deploymentStatus !== "Failed" || proof.phase !== "Completed" || proof.rollbackTargetVersion !== null ||
          (marker.protocol === "inspection-v1" ? proof.reconciliationOnly !== true : proof.restorationAuthorized !== true) || proof.runtimeAbsentVerified !== true) continue;
      result.set(candidate.appGroupId, Math.max(result.get(candidate.appGroupId) ?? 0, candidate.version));
    }
    return result;
  }

  private async inFlightSnapshots(
    tx: Prisma.TransactionClient,
    excludedAppGroupId?: string,
  ): Promise<CapacityDeploymentSnapshot[] | null> {
    const rows = await tx.appGroupDeployment.findMany({
      where: {
        ...(excludedAppGroupId ? { appGroupId: { not: excludedAppGroupId } } : {}),
        OR: [
          { status: { in: [DeploymentStatus.Deploying, DeploymentStatus.RollingBack] }, phase: { in: Array.from(ADMITTED_PHASES) } },
          { status: DeploymentStatus.RollbackFailed },
          { status: DeploymentStatus.Failed, phase: { in: POSSIBLY_APPLIED_PHASES } },
        ],
      },
      select: { id: true, stackConfig: true, appGroupId: true, version: true, status: true, phase: true,
        errorCode: true, correlationId: true, leaseOwner: true, leaseExpiresAt: true, rollbackTargetVersion: true,
        appGroup: { select: { tenantId: true } } },
    });
    const groupIds = [...new Set(rows.map(row => row.appGroupId).filter(Boolean))];
    const successes = groupIds.length ? await tx.appGroupDeployment.findMany({
      where: { appGroupId: { in: groupIds }, status: { in: [DeploymentStatus.Succeeded, DeploymentStatus.RolledBack] } },
      orderBy: { version: "desc" },
      select: { appGroupId: true, version: true, status: true, rollbackTargetVersion: true, stackConfig: true },
    }) : [];
    const absence = await this.verifiedAbsenceBoundaries(tx, rows);
    const snapshots: CapacityDeploymentSnapshot[] = [];
    for (const row of rows) {
      const boundary = successes.find(success => success.appGroupId === row.appGroupId);
      const previous = boundary?.status === DeploymentStatus.RolledBack
        ? successes.find(success => success.appGroupId === row.appGroupId && success.status === DeploymentStatus.Succeeded && success.version === boundary.rollbackTargetVersion)
        : boundary;
      if (boundary && !previous) return null;
      if (boundary && boundary.version > row.version) continue;
      if (!boundary && row.version <= (absence.get(row.appGroupId) ?? -1)) continue;
      const snapshot = this.parseSnapshot(row.stackConfig);
      if (!snapshot) return null;
      if (previous) {
        const rollback = this.parseSnapshot(previous.stackConfig);
        if (!rollback || rollback.appGroup.id !== snapshot.appGroup.id ||
            rollback.appGroup.tenantId !== snapshot.appGroup.tenantId) return null;
        snapshot.rollbackSnapshot = rollback;
      }
      snapshots.push(snapshot);
    }
    return snapshots;
  }

  private async platformCapacity(tx: Prisma.TransactionClient) {
    const rows = await tx.$queryRaw<PlatformCapacityRow[]>(Prisma.sql`
      SELECT
        c."health"::text AS "health",
        COALESCE(SUM(r."availableCpuNano") FILTER (
          WHERE r."status" = 'Ready'
            AND r."availability" = 'Active'
            AND r."maintenance" = false
            AND r."health" IN ('Healthy', 'Degraded')
        ), 0)::bigint AS "availableCpuNano",
        COALESCE(SUM(r."availableMemoryBytes") FILTER (
          WHERE r."status" = 'Ready'
            AND r."availability" = 'Active'
            AND r."maintenance" = false
            AND r."health" IN ('Healthy', 'Degraded')
        ), 0)::bigint AS "availableMemoryBytes",
        COUNT(*) FILTER (
          WHERE r."status" = 'Ready'
            AND r."availability" = 'Active'
            AND r."maintenance" = false
            AND r."health" IN ('Healthy', 'Degraded')
        )::bigint AS "schedulableNodeCount",
        COALESCE(
          ARRAY_AGG(r."swarmNodeId" ORDER BY r."swarmNodeId") FILTER (
            WHERE r."status" = 'Ready'
              AND r."availability" = 'Active'
              AND r."maintenance" = false
              AND r."health" IN ('Healthy', 'Degraded')
          ),
          ARRAY[]::text[]
        ) AS "schedulableNodeIds"
      FROM "SwarmCluster" c
      LEFT JOIN "RemoteLocation" r ON TRUE
      WHERE c."id" = ${SWARM_CLUSTER_SINGLETON_ID}::uuid
      GROUP BY c."id", c."health"
      LIMIT 1
    `);

    return rows[0] ?? null;
  }

  private async validateStorageBackends(
    tx: Prisma.TransactionClient,
    snapshot: CapacityDeploymentSnapshot,
  ) {
    const volumeIds = Array.from(
      new Set(
        snapshot.singleApps.flatMap((singleApp) =>
          singleApp.volumes.map((volume) => volume.volumeId),
        ),
      ),
    );
    if (volumeIds.length === 0) {
      return null;
    }

    const volumes = await tx.volume.findMany({
      where: {
        id: { in: volumeIds },
        tenantId: snapshot.appGroup.tenantId,
      },
      select: {
        id: true,
        storageBackend: {
          select: {
            id: true,
            status: true,
            health: true,
            maintenance: true,
            capacityTotal: true,
            capacityAvailable: true,
          },
        },
      },
    });

    if (volumes.length !== volumeIds.length) {
      return this.platformUnavailable(
        "A referenced Volume or StorageBackend is unavailable",
      );
    }

    const checked = new Set<string>();
    for (const volume of volumes) {
      const backend = volume.storageBackend;
      if (checked.has(backend.id)) {
        continue;
      }
      checked.add(backend.id);

      if (backend.maintenance) {
        return this.platformUnavailable(
          `StorageBackend ${backend.id} is in maintenance`,
        );
      }
      if (backend.status !== "Ready") {
        return this.platformUnavailable(
          `StorageBackend ${backend.id} is not Ready`,
        );
      }
      if (backend.health !== "Healthy" && backend.health !== "Degraded") {
        return this.platformUnavailable(
          `StorageBackend ${backend.id} health is ${backend.health}`,
        );
      }
      if (
        backend.capacityTotal === null ||
        backend.capacityAvailable === null
      ) {
        return this.platformUnavailable(
          `StorageBackend ${backend.id} capacity is unavailable`,
        );
      }
    }

    return null;
  }

  private async occupiedCapacity(
    tx: Prisma.TransactionClient,
    excludedAppGroupId: string,
  ): Promise<
    | { success: true; occupied: CapacityDemand }
    | { success: false; errorCode: "PlatformUnavailable"; message: string }
  > {
    const deployments = await tx.appGroupDeployment.findMany({
      where: {
        OR: [
          { status: DeploymentStatus.Succeeded },
          { status: DeploymentStatus.RolledBack },
          { status: DeploymentStatus.Deploying },
          { status: DeploymentStatus.RollingBack },
          { status: DeploymentStatus.RollbackFailed },
          { status: DeploymentStatus.Failed, phase: { in: POSSIBLY_APPLIED_PHASES } },
        ],
      },
      select: {
        id: true, errorCode: true, correlationId: true, leaseOwner: true, leaseExpiresAt: true,
        appGroup: { select: { tenantId: true } },
        appGroupId: true,
        version: true,
        status: true,
        phase: true,
        rollbackTargetVersion: true,
        stackConfig: true,
      },
    });

    const absence = await this.verifiedAbsenceBoundaries(tx, deployments);
    const byAppGroup = new Map<string, DeploymentReservationRow[]>();
    for (const deployment of deployments) {
      const rows = byAppGroup.get(deployment.appGroupId) ?? [];
      rows.push(deployment);
      byAppGroup.set(deployment.appGroupId, rows);
    }

    let occupied: CapacityDemand = { cpuNano: 0n, memoryBytes: 0n };
    for (const rows of byAppGroup.values()) {
      const boundary = rows
        .filter(row => row.status === DeploymentStatus.Succeeded || row.status === DeploymentStatus.RolledBack)
        .sort((a, b) => b.version - a.version)[0];
      const succeeded = boundary?.status === DeploymentStatus.RolledBack
        ? rows.find(row => row.status === DeploymentStatus.Succeeded && row.version === boundary.rollbackTargetVersion)
        : boundary;
      if (boundary && !succeeded) return this.platformUnavailable(`Cannot account restored capacity for AppGroup ${boundary.appGroupId}`);
      const active = rows.filter(row =>
        row.version > (boundary?.version ?? absence.get(row.appGroupId) ?? -1) &&
        (row.status === DeploymentStatus.RollbackFailed ||
          (row.status === DeploymentStatus.Failed && POSSIBLY_APPLIED_PHASES.includes(row.phase)) ||
          ((row.status === DeploymentStatus.Deploying || row.status === DeploymentStatus.RollingBack) &&
            ADMITTED_PHASES.has(row.phase))),
      );
      let demand: CapacityDemand = { cpuNano: 0n, memoryBytes: 0n };
      const previous = succeeded ? this.parseSnapshot(succeeded.stackConfig) : null;
      if (succeeded && !previous) {
        return this.platformUnavailable(
          `Cannot account previous capacity for AppGroup ${succeeded.appGroupId}`,
        );
      }
      const sameGroup = rows[0].appGroupId === excludedAppGroupId;
      let previousByApp: Map<string, CapacityDemand> | undefined;
      if (previous && !sameGroup) {
        previousByApp = await this.runtimeDemandByApp(tx, previous);
        demand = this.sumDemand(previousByApp);
        if (active.length) {
          const restored = snapshotDemand(previous);
          demand = { cpuNano: demand.cpuNano > restored.cpuNano ? demand.cpuNano : restored.cpuNano, memoryBytes: demand.memoryBytes > restored.memoryBytes ? demand.memoryBytes : restored.memoryBytes };
        }
      }
      for (const row of active) {
        const parsed = this.parseSnapshot(row.stackConfig);
        if (!parsed) {
          return this.platformUnavailable(
            `Cannot account deployment capacity for AppGroup ${row.appGroupId}`,
          );
        }
        const target = snapshotDemand(parsed);
        // Multiple unresolved attempts may leave distinct service identities
        // live. Only a single ordered replacement may credit the baseline.
        if (!sameGroup && active.length === 1 && previous && row.status !== DeploymentStatus.RollbackFailed && row.status !== DeploymentStatus.Failed) {
          demand = this.rolloutReservation(parsed, target, previous, demand, previousByApp);
        } else {
          demand = { cpuNano: demand.cpuNano + target.cpuNano, memoryBytes: demand.memoryBytes + target.memoryBytes };
        }
      }
      occupied = {
        cpuNano: occupied.cpuNano + demand.cpuNano,
        memoryBytes: occupied.memoryBytes + demand.memoryBytes,
      };
    }

    return { success: true, occupied };
  }

  private rolloutReservation(
    snapshot: CapacityDeploymentSnapshot,
    target: CapacityDemand,
    deployed: CapacityDeploymentSnapshot,
    previous: CapacityDemand,
    previousByApp?: Map<string, CapacityDemand>,
  ): CapacityDemand {
    const demandOf = (
      app: CapacityDeploymentSnapshot["singleApps"][number],
      groupRuntimeState: CapacityDeploymentSnapshot["appGroup"]["runtimeState"],
    ) =>
      snapshotDemand({
        appGroup: { runtimeState: groupRuntimeState },
        singleApps: [{ ...app }],
      });
    const add = (left: CapacityDemand, right: CapacityDemand): CapacityDemand => ({
      cpuNano: left.cpuNano + right.cpuNano,
      memoryBytes: left.memoryBytes + right.memoryBytes,
    });
    const maximum = (left: CapacityDemand, right: CapacityDemand): CapacityDemand => ({
      cpuNano: left.cpuNano > right.cpuNano ? left.cpuNano : right.cpuNano,
      memoryBytes: left.memoryBytes > right.memoryBytes ? left.memoryBytes : right.memoryBytes,
    });

    const oldById = new Map(deployed.singleApps.map(app => [app.id, app]));
    const uniqueIds = (apps: CapacityDeploymentSnapshot["singleApps"]) =>
      apps.every((app, index, all) =>
        typeof app.id === "string" && app.id.length > 0 &&
        all.findIndex(other => other.id === app.id) === index);
    if (!uniqueIds(snapshot.singleApps) || !uniqueIds(deployed.singleApps)) {
      return add(target, previous);
    }

    let reserved: CapacityDemand = { cpuNano: 0n, memoryBytes: 0n };
    for (const app of snapshot.singleApps) {
      if (app.runtimeState !== "Running" || app.desiredReplicas <= 0) continue;
      const appId = app.id as string;
      const old = oldById.get(appId);
      const targetApp = demandOf(app, snapshot.appGroup.runtimeState);
      if (!old) {
        reserved = add(reserved, targetApp);
        continue;
      }
      // Live demand bounds a retained app, but must never under-reserve its
      // declared rollback allocation when the app is currently stopped (zero
      // actual replicas): rollbackAfterRuntimeFailure() reapplies the immutable
      // previous artifact at its declared size.
      const previousApp = maximum(
        demandOf(old, deployed.appGroup.runtimeState),
        previousByApp?.get(appId) ?? { cpuNano: 0n, memoryBytes: 0n },
      );
      if (this.isStructurallyNonIncreasing(app, old)) {
        reserved = add(reserved, maximum(targetApp, previousApp));
      } else if (this.isIdentityChanged(app, old)) {
        reserved = add(reserved, add(targetApp, previousApp));
      } else {
        // A stop-first scale change can overlap in either direction: scale-out
        // starts added slots while the old task drains, and a rollback that
        // re-applies the previous artifact starts restored slots while the
        // candidate task is still running. Reserve the larger peak.
        const forwardAdded = Math.max(0, app.desiredReplicas - old.desiredReplicas);
        const reverseAdded = Math.max(0, old.desiredReplicas - app.desiredReplicas);
        const forwardOverlap = forwardAdded > 0
          ? add(previousApp, demandOf(
            { ...app, desiredReplicas: forwardAdded },
            snapshot.appGroup.runtimeState,
          ))
          : previousApp;
        const reverseOverlap = reverseAdded > 0
          ? add(targetApp, demandOf(
            { ...old, desiredReplicas: reverseAdded },
            deployed.appGroup.runtimeState,
          ))
          : targetApp;
        reserved = add(
          reserved,
          maximum(targetApp, maximum(previousApp, maximum(forwardOverlap, reverseOverlap))),
        );
      }
    }

    for (const old of deployed.singleApps) {
      const oldId = old.id as string;
      const stillLive = snapshot.singleApps.some(
        app => app.id === old.id && app.runtimeState === "Running" && app.desiredReplicas > 0,
      );
      if (!stillLive) {
        // A removed/stopped app still occupies its declared allocation during
        // the overlap, but must never under-reserve drained replicas that are
        // live beyond the last committed snapshot. Apps stopped in the artifact
        // may still have been started at runtime, so their live demand is kept.
        reserved = add(
          reserved,
          maximum(
            demandOf(old, deployed.appGroup.runtimeState),
            previousByApp?.get(oldId) ?? { cpuNano: 0n, memoryBytes: 0n },
          ),
        );
      }
    }

    return reserved;
  }

  private isStructurallyNonIncreasing(
    app: CapacityDeploymentSnapshot["singleApps"][number],
    old: CapacityDeploymentSnapshot["singleApps"][number],
  ): boolean {
    if (!app.id || !old.id || app.id !== old.id) return false;
    if (!app.name || !old.name) return false;
    if (app.name.replaceAll("-", "_") !== old.name.replaceAll("-", "_")) return false;
    if (app.updatePolicy?.order !== "stop-first" || old.updatePolicy?.order !== "stop-first") return false;
    if (app.runtimeState !== old.runtimeState) return false;
    if (app.desiredReplicas > old.desiredReplicas) return false;
    if (app.resources.gpu !== old.resources.gpu) return false;
    const nextUnit = snapshotDemand({ appGroup: { runtimeState: "Running" },
      singleApps: [{ ...app, runtimeState: "Running", desiredReplicas: 1 }] });
    const oldUnit = snapshotDemand({ appGroup: { runtimeState: "Running" },
      singleApps: [{ ...old, runtimeState: "Running", desiredReplicas: 1 }] });
    return nextUnit.cpuNano <= oldUnit.cpuNano &&
      nextUnit.memoryBytes <= oldUnit.memoryBytes;
  }

  private isIdentityChanged(
    app: CapacityDeploymentSnapshot["singleApps"][number],
    old: CapacityDeploymentSnapshot["singleApps"][number],
  ): boolean {
    if (!app.id || !old.id || app.id !== old.id) return true;
    if (!app.name || !old.name) return true;
    if (app.name.replaceAll("-", "_") !== old.name.replaceAll("-", "_")) return true;
    if (app.updatePolicy?.order !== "stop-first" || old.updatePolicy?.order !== "stop-first") return true;
    return false;
  }

  private async runtimeDemandByApp(
    tx: Prisma.TransactionClient,
    snapshot: CapacityDeploymentSnapshot,
    override?: RuntimeDemandOverride,
  ): Promise<Map<string, CapacityDemand>> {
    const result = new Map<string, CapacityDemand>();
    const setDeclared = (
      singleApp: CapacityDeploymentSnapshot["singleApps"][number],
      key: string,
    ) => {
      result.set(key, snapshotDemand({
        appGroup: { runtimeState: snapshot.appGroup.runtimeState },
        singleApps: [singleApp],
      }));
    };

    const singleAppIds = snapshot.singleApps
      .map((singleApp) => singleApp.id)
      .filter((id): id is string => typeof id === "string");
    if (singleAppIds.length !== snapshot.singleApps.length) {
      snapshot.singleApps.forEach((singleApp, index) => {
        setDeclared(singleApp, singleApp.id ?? `unkeyed-${index}`);
      });
      return result;
    }

    const appGroup = await tx.appGroup.findUnique({
      where: { id: snapshot.appGroup.id },
      select: { runtimeState: true },
    });
    if (!appGroup) {
      snapshot.singleApps.forEach((singleApp) =>
        setDeclared(singleApp, singleApp.id as string));
      return result;
    }

    const currentSingleApps = await tx.singleApp.findMany({
      where: {
        appGroupId: snapshot.appGroup.id,
        id: { in: singleAppIds },
      },
      select: {
        id: true,
        runtimeState: true,
        desiredReplicas: true,
        actualReplicas: true,
      },
    });
    const currentById = new Map(
      currentSingleApps.map((singleApp) => [singleApp.id, singleApp]),
    );
    const appGroupRuntimeState =
      override?.appGroupRuntimeState ?? appGroup.runtimeState;

    for (const singleApp of snapshot.singleApps) {
      const appId = singleApp.id as string;
      const current = currentById.get(appId);
      if (!current) {
        setDeclared(singleApp, appId);
        continue;
      }

      const currentRuntimeState =
        override?.singleAppId === singleApp.id
          ? (override?.singleAppRuntimeState ?? current.runtimeState)
          : current.runtimeState;
      // Only the last successfully deployed snapshot defines the desired
      // allocation. A draft replica edit has not reached the Swarm yet.
      // Runtime start of a previously stopped snapshot must still reserve
      // the deployed replica count, not bypass admission with zero demand.
      const deployedReplicas = Math.max(0, singleApp.desiredReplicas);
      const liveRunning =
        appGroupRuntimeState === "Running" && currentRuntimeState === "Running";
      const replicas = liveRunning
        ? Math.max(deployedReplicas, Math.max(0, current.actualReplicas))
        : Math.max(0, current.actualReplicas);
      result.set(appId, snapshotDemand({
        appGroup: { runtimeState: "Running" },
        singleApps: [
          {
            runtimeState: "Running",
            desiredReplicas: replicas,
            resources: singleApp.resources,
          },
        ],
      }));
    }

    return result;
  }

  private sumDemand(map: Map<string, CapacityDemand>): CapacityDemand {
    let demand: CapacityDemand = { cpuNano: 0n, memoryBytes: 0n };
    for (const value of map.values()) {
      demand = {
        cpuNano: demand.cpuNano + value.cpuNano,
        memoryBytes: demand.memoryBytes + value.memoryBytes,
      };
    }
    return demand;
  }

  private async succeededRuntimeDemand(
    tx: Prisma.TransactionClient,
    snapshot: CapacityDeploymentSnapshot,
    override?: RuntimeDemandOverride,
  ): Promise<CapacityDemand> {
    return this.sumDemand(await this.runtimeDemandByApp(tx, snapshot, override));
  }

  private parseSnapshot(stackConfig: string | null): CapacityDeploymentSnapshot | null {
    if (!stackConfig) {
      return null;
    }
    try {
      const parsed = JSON.parse(stackConfig) as CapacityDeploymentSnapshot;
      if (
        !parsed?.appGroup ||
        typeof parsed.appGroup.id !== "string" ||
        typeof parsed.appGroup.runtimeState !== "string" ||
        !Array.isArray(parsed.singleApps) ||
        parsed.singleApps.some(app =>
          !app || !["Running", "Stopped"].includes(app.runtimeState) ||
          !Number.isSafeInteger(app.desiredReplicas) || app.desiredReplicas < 0 ||
          !app.resources ||
          typeof app.resources.memoryBytes !== "string" ||
          !/^[0-9]+$/.test(app.resources.memoryBytes) ||
          !Array.isArray(app.volumes)
        )
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private platformUnavailable(message: string) {
    return {
      success: false as const,
      errorCode: "PlatformUnavailable" as const,
      message,
    };
  }
}
