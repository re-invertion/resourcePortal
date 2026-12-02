import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  correlatedExistingDemand,
  evaluateHybridNodeAdmission,
  predictAppMemory,
  type AppMemoryPrediction,
  type CapacityPolicy,
  type HybridNodeDecision,
  type MemoryObservation,
} from "./capacity-hybrid.logic";
import { CapacityPolicyService } from "./capacity-policy.service";
import { CapacityTelemetryStore } from "./capacity-telemetry.store";
import { SwarmCapacityNodeProbeRouter } from "./swarm-capacity-node-probe-router";
import type { CapacityDeploymentSnapshot } from "./capacity-preflight.service";

type RunningAppCapacity = {
  appId: string;
  hardLimitBytes: bigint;
  replicas: number;
  serviceName?: string;
  reverseStopFirst?: boolean;
  generation?: string;
};

type AdmissionAppEvidence = {
  appId: string;
  generation?: string;
  replicas: number;
  hardLimitBytes: bigint;
  predictedBytes: bigint;
  confidence: number;
  recentOomEvents: bigint;
};

type AdmissionNodeEvidence = {
  nodeId: string;
  observedAt: string;
  memoryCurrentBytes: bigint;
  memoryAvailableBytes: bigint;
  memoryTotalBytes: bigint;
  memoryPsiSomeAvg10?: number;
  memoryPsiFullAvg10?: number;
  p99Bytes: bigint;
  sampleCount: number;
};

type AdmissionEvidence = {
  generatedAt: string;
  nodes: AdmissionNodeEvidence[];
  apps: AdmissionAppEvidence[];
};

type AdmissionPrediction = Pick<
  AppMemoryPrediction,
  "appId" | "predictedBytes" | "confidence" | "recentOomEvents"
>;

export type HybridAdmissionEvaluation =
  | {
      usable: true;
      decision: HybridNodeDecision;
      predictions: AdmissionPrediction[];
      requestedPredictedBytes: bigint;
      reason: string;
    }
  | {
      usable: false;
      reason: string;
    };

export type ReplicaCoverage = {
  missingReplicaCount: number;
  unexpectedReplicaCount: number;
  unknownAppCount: number;
  driftingAppIds: string[];
  observedReplicaCounts: Record<string, number>;
};

@Injectable()
export class CapacityTelemetryService {
  private readonly logger = new Logger(CapacityTelemetryService.name);

  constructor(
    private readonly store: CapacityTelemetryStore,
    private readonly policyService: CapacityPolicyService,
    private readonly prisma: PrismaService,
    private readonly nodeProbe: SwarmCapacityNodeProbeRouter,
  ) {}

  async restorePolicy() {
    const stored = await this.prisma.workerReconciliationState.findFirst({
      where: { key: "capacityPolicy" },
      orderBy: { updatedAt: "desc" },
      select: { lastResult: true },
    });
    if (
      !stored?.lastResult ||
      typeof stored.lastResult !== "object" ||
      Array.isArray(stored.lastResult)
    ) {
      return;
    }
    try {
      this.policyService.set(stored.lastResult);
    } catch (error) {
      this.logger.warn(
        "Ignoring invalid persisted capacity policy: " +
          (error instanceof Error ? error.message : "unknown error"),
      );
    }
  }

  async updatePolicy(input: Record<string, unknown>) {
    const policy = this.policyService.set(input);
    const worker = await this.prisma.workerRuntimeState.findFirst({
      orderBy: { heartbeatAt: "desc" },
      select: { workerId: true },
    });
    if (!worker) {
      throw new Error(
        "Capacity policy cannot be persisted until a ResourcePortal worker has registered",
      );
    }
    const now = new Date();
    const lastResult = this.jsonValue(this.policyService.serialize(policy));
    await this.prisma.workerReconciliationState.upsert({
      where: {
        workerId_key: {
          workerId: worker.workerId,
          key: "capacityPolicy",
        },
      },
      create: {
        workerId: worker.workerId,
        key: "capacityPolicy",
        lastStartedAt: now,
        lastCompletedAt: now,
        lastSuccessAt: now,
        lastDurationMs: 0,
        lastResult,
        successCount: 1,
        failureCount: 0,
      },
      update: {
        lastStartedAt: now,
        lastCompletedAt: now,
        lastSuccessAt: now,
        lastDurationMs: 0,
        lastResult,
        lastError: null,
        successCount: { increment: 1 },
      },
    });
    return this.policyService.serialize(policy);
  }

  policy() {
    return this.policyService.current();
  }

  async observeNow(): Promise<{ points: MemoryObservation[]; replicaCoverage: ReplicaCoverage }> {
    const observedAt = new Date().toISOString();
    const reports = await this.nodeProbe.collect();
    const [schedulableNodeIds, runningReplicaRows] = await Promise.all([
      this.schedulableNodeIds(),
      this.prisma.singleApp.findMany({
        where: {
          OR: [
            { runtimeState: "Running", pendingDeletion: false, appGroup: { runtimeState: "Running" } },
            { actualReplicas: { gt: 0 } },
          ],
        },
        select: { id: true, actualReplicas: true },
      }),
    ]);
    const reportByNodeId = new Map(
      reports.map((report) => [report.swarmNodeId, report] as const),
    );
    if (reportByNodeId.size !== reports.length) {
      throw new Error("authenticated Swarm capacity telemetry contains duplicate node reports");
    }
    const missingNodeIds = schedulableNodeIds.filter(
      (nodeId) => !reportByNodeId.has(nodeId),
    );
    if (missingNodeIds.length > 0) {
      throw new Error(
        "authenticated Swarm capacity telemetry does not cover every schedulable node (" + missingNodeIds.length + " missing of " + schedulableNodeIds.length + " expected)",
      );
    }
    const coveredReports = schedulableNodeIds.map(
      (nodeId) => reportByNodeId.get(nodeId)!,
    );

    const totalBytes = coveredReports.reduce(
      (sum, report) => sum + BigInt(report.memoryTotalBytes),
      0n,
    );
    const availableBytes = coveredReports.reduce(
      (sum, report) => sum + BigInt(report.memoryAvailableBytes),
      0n,
    );
    const containers = reports.flatMap((report) =>
      report.containers.map((container) => ({ report, container })),
    );
    const expectedReplicaCounts = new Map(
      runningReplicaRows.map((app) => [
        app.id,
        Math.max(0, app.actualReplicas),
      ] as const),
    );
    const observedReplicaCounts = new Map<string, number>();
    const observedContainerIds = new Set<string>();
    let unknownAppCount = 0;
    let unknownAppOomEvents = 0n;
    const unknownAppIds = new Set<string>();
    for (const { container } of containers) {
      if (observedContainerIds.has(container.id)) {
        throw new Error("application replica telemetry contains duplicate containers");
      }
      observedContainerIds.add(container.id);
      if (!expectedReplicaCounts.has(container.appId)) {
        // A task can start between the runtime reconciliation and the node
        // census. Its app-level point is omitted below so admission falls back
        // to the declared hard limit, but node-level evidence is still emitted.
        unknownAppCount += 1;
        unknownAppIds.add(container.appId);
        unknownAppOomEvents += BigInt(container.oomEvents);
        continue;
      }
      observedReplicaCounts.set(
        container.appId,
        (observedReplicaCounts.get(container.appId) ?? 0) + 1,
      );
    }
    // An unknown app that reports OOM has no running-app entry to carry its
    // counter into admission evidence, so publishing would understate the
    // required safety reserve. Fail closed and let admission fall back to
    // Strict instead of admitting with a discounted reserve.
    if (unknownAppOomEvents > 0n) {
      throw new Error(
        "unknown application containers report OOM events that Hybrid admission cannot account for",
      );
    }
    let missingReplicaCount = 0;
    let unexpectedReplicaCount = 0;
    const driftingAppIds = new Set<string>(unknownAppIds);
    for (const [appId, expectedReplicas] of expectedReplicaCounts) {
      const observed = observedReplicaCounts.get(appId) ?? 0;
      missingReplicaCount += Math.max(0, expectedReplicas - observed);
      unexpectedReplicaCount += Math.max(0, observed - expectedReplicas);
      if (observed !== expectedReplicas) {
        driftingAppIds.add(appId);
      }
    }

    const byApp = new Map<string, typeof containers>();
    for (const entry of containers) {
      const group = byApp.get(entry.container.appId) ?? [];
      group.push(entry);
      byApp.set(entry.container.appId, group);
    }

    const points: MemoryObservation[] = [];
    for (const [appId, group] of byApp) {
      const drifting = driftingAppIds.has(appId);
      const current = group.reduce(
        (sum, item) => sum + BigInt(item.container.memoryCurrentBytes),
        0n,
      );
      const peak = group.reduce(
        (sum, item) => sum + BigInt(item.container.memoryPeakBytes),
        0n,
      );
      const oom = group.reduce(
        (sum, item) => sum + BigInt(item.container.oomEvents),
        0n,
      );
      const started = group
        .map((item) => item.container.startedAt)
        .filter((value): value is string => Boolean(value))
        .sort()
        .at(-1);
      points.push({
        observedAt,
        nodeId:
          reports.length === 1
            ? reports[0].swarmNodeId
            : "cluster",
        appId,
        replicaCount: observedReplicaCounts.get(appId),
        containerId: group
          .map((item) => item.container.id)
          .sort()
          .join(","),
        containerStartedAt: started,
        // A drifting app has incomplete replica coverage, so its aggregated
        // memory is unreliable and must not feed the historical prediction.
        // Its OOM counters are retained so a fresh OOM during drift is not
        // silently discarded and the enlarged safety reserve stays enabled.
        memoryCurrentBytes: drifting ? 0n : current,
        memoryPeakBytes: drifting ? 0n : peak > current ? peak : current,
        oomEvents: oom,
        memoryIncomplete: drifting || undefined,
        memoryPsiSomeAvg10: Math.max(
          ...group.map((item) =>
            Math.max(
              item.report.memoryPsiSomeAvg10,
              item.container.memoryPsiSomeAvg10 ?? 0,
            ),
          ),
        ),
        memoryPsiFullAvg10: Math.max(
          ...group.map((item) =>
            Math.max(
              item.report.memoryPsiFullAvg10,
              item.container.memoryPsiFullAvg10 ?? 0,
            ),
          ),
        ),
        nodeMemoryAvailableBytes: availableBytes,
        nodeMemoryTotalBytes: totalBytes,
        bucketSeconds: 30,
      });
    }

    for (const report of coveredReports) {
      const current = report.containers.reduce(
        (sum, item) => sum + BigInt(item.memoryCurrentBytes),
        0n,
      );
      points.push({
        observedAt,
        nodeId: report.swarmNodeId,
        memoryCurrentBytes: current,
        memoryPeakBytes: current,
        oomEvents: report.containers.reduce(
          (sum, item) => sum + BigInt(item.oomEvents),
          0n,
        ),
        memoryPsiSomeAvg10: report.memoryPsiSomeAvg10,
        memoryPsiFullAvg10: report.memoryPsiFullAvg10,
        nodeMemoryAvailableBytes: BigInt(report.memoryAvailableBytes),
        nodeMemoryTotalBytes: BigInt(report.memoryTotalBytes),
        bucketSeconds: 30,
      });
    }

    // Collection time is part of evidence age, not a fresh timestamp
    // assigned after a slow probe. Do not publish an already expired census.
    const ageMs = Date.now() - Date.parse(observedAt);
    if (ageMs < 0 || ageMs >= this.policy().maxTelemetryAgeSeconds * 1000) {
      throw new Error("Swarm capacity telemetry expired during collection");
    }
    await this.store.append(points, this.policy());
    return {
      points,
      replicaCoverage: {
        missingReplicaCount,
        unexpectedReplicaCount,
        unknownAppCount,
        driftingAppIds: [...driftingAppIds],
        observedReplicaCounts: Object.fromEntries(observedReplicaCounts),
      },
    };
  }

  async evaluateAdmission(input: {
    snapshot: CapacityDeploymentSnapshot;
    runningApps: RunningAppCapacity[];
    inFlightSnapshots: CapacityDeploymentSnapshot[];
    schedulableNodeIds: string[];
    runtimeStart?: boolean;
    rollbackSnapshot?: CapacityDeploymentSnapshot;
  }): Promise<HybridAdmissionEvaluation> {
    await this.restorePolicy();
    const policy = this.policy();
    if (policy.mode !== "Hybrid") {
      return { usable: false, reason: "capacity mode is Strict" };
    }

    // Admission is intentionally driven by the worker-published PostgreSQL
    // snapshot. The API container is not allowed to mount or write the
    // storage-authoritative host path used by the worker's JSONL history.
    const evidence = await this.persistedAdmissionEvidence(policy);
    if (!evidence) {
      return {
        usable: false,
        reason: "fresh worker-published Hybrid admission telemetry is unavailable",
      };
    }

    const expectedNodeIds = new Set(input.schedulableNodeIds);
    if (
      input.schedulableNodeIds.length < 1 ||
      expectedNodeIds.size !== input.schedulableNodeIds.length
    ) {
      return {
        usable: false,
        reason: "schedulable Swarm node identity inventory is invalid",
      };
    }

    const freshByNodeId = new Map(
      evidence.nodes
        .filter((node) => {
          const ageMs = Date.now() - Date.parse(node.observedAt);
          return (
            Number.isFinite(ageMs) &&
            ageMs >= 0 &&
            ageMs <= policy.maxTelemetryAgeSeconds * 1000
          );
        })
        .map((node) => [node.nodeId, node] as const),
    );
    const missingNodeIds = input.schedulableNodeIds.filter(
      (nodeId) => !freshByNodeId.has(nodeId),
    );
    if (missingNodeIds.length > 0) {
      return {
        usable: false,
        reason:
          "authenticated fresh per-node telemetry does not cover every schedulable Swarm node",
      };
    }
    const latestNodes = input.schedulableNodeIds.map(
      (nodeId) => freshByNodeId.get(nodeId)!,
    );

    const evidenceByApp = new Map(
      evidence.apps.map((item) => [item.appId, item] as const),
    );
    const currentByApp = new Map(
      input.runningApps.map((item) => [item.appId, item] as const),
    );
    const currentPredictionByApp = new Map<string, bigint>();
    const predictions: AdmissionPrediction[] = [];
    let sumAppPredictedBytes = 0n;
    let recentOomEvents = 0n;

    for (const running of input.runningApps) {
      const candidate = evidenceByApp.get(running.appId);
      const observed = candidate && running.generation !== undefined &&
        candidate.generation === running.generation && candidate.hardLimitBytes * BigInt(running.replicas) ===
        running.hardLimitBytes * BigInt(candidate.replicas) ? candidate : undefined;
      if (!observed) evidenceByApp.delete(running.appId);
      const predictedBytes = observed
        ? this.scalePrediction(
            observed.predictedBytes,
            observed.replicas,
            running.replicas,
            running.hardLimitBytes,
          )
        : running.hardLimitBytes;
      currentPredictionByApp.set(running.appId, predictedBytes);
      const confidence =
        observed && running.replicas <= observed.replicas
          ? observed.confidence
          : 0;
      const appOom = observed?.recentOomEvents ?? 0n;
      predictions.push({
        appId: running.appId,
        predictedBytes,
        confidence,
        recentOomEvents: appOom,
      });
      sumAppPredictedBytes += predictedBytes;
      recentOomEvents += appOom;
    }

    const minAppConfidence =
      predictions.length === 0
        ? 0
        : Math.min(...predictions.map((item) => item.confidence));

    let requestedPredictedBytes = this.incrementalPrediction(
      input.snapshot,
      currentByApp,
      evidenceByApp,
      currentPredictionByApp,
      input.runtimeStart,
    );
    // A previous artifact may restore stopped or removed services. Its
    // declared demand is not necessarily represented by the running baseline.
    const restorationDemand = (target: CapacityDeploymentSnapshot, rollback?: CapacityDeploymentSnapshot) => {
      let missing = 0n;
      if (rollback?.appGroup.runtimeState === "Running") {
        for (const app of rollback.singleApps) {
          if (app.runtimeState !== "Running" || app.desiredReplicas <= 0) continue;
          const restored = BigInt(app.resources.memoryBytes) * BigInt(app.desiredReplicas);
          const live = app.id ? currentByApp.get(app.id) : undefined;
          const retained = target.appGroup.runtimeState === "Running" && target.singleApps.some(next =>
            next.id === app.id && next.runtimeState === "Running" && next.desiredReplicas > 0);
          const baseline = live && app.id
            ? (retained ? live.hardLimitBytes : currentPredictionByApp.get(app.id) ?? live.hardLimitBytes)
            : 0n;
          if (restored > baseline) missing += restored - baseline;
        }
      }
      return missing;
    };
    requestedPredictedBytes += restorationDemand(input.snapshot, input.rollbackSnapshot);
    const inFlightPredictedBytes = input.inFlightSnapshots.reduce(
      (sum, snapshot) =>
        sum +
        this.incrementalPrediction(snapshot, currentByApp, evidenceByApp, currentPredictionByApp) +
        restorationDemand(snapshot, snapshot.rollbackSnapshot),
      0n,
    );

    const decisions: Array<HybridNodeDecision & { nodeId: string }> = [];
    for (const latest of latestNodes) {
      const predictedExistingBytes = correlatedExistingDemand({
        sumAppPredictedBytes,
        nodeP99Bytes: latest.p99Bytes,
        currentAppMemoryBytes: latest.memoryCurrentBytes,
        minAppConfidence,
        nodeSampleCount: latest.sampleCount,
        policy,
      });
      const decision = evaluateHybridNodeAdmission({
        nodeMemoryTotalBytes: latest.memoryTotalBytes,
        nodeMemoryAvailableBytes: latest.memoryAvailableBytes,
        currentAppMemoryBytes: latest.memoryCurrentBytes,
        predictedExistingBytes,
        requestedPredictedBytes,
        inFlightPredictedBytes,
        memoryPsiSomeAvg10: latest.memoryPsiSomeAvg10,
        memoryPsiFullAvg10: latest.memoryPsiFullAvg10,
        recentOomEvents,
        policy,
      });
      decisions.push({ ...decision, nodeId: latest.nodeId });
    }

    const denied = decisions.find((item) => !item.allowed);
    const mostConstrained = [...decisions].sort((a, b) => {
      const aHeadroom = a.deployableHeadroomBytes ?? 0n;
      const bHeadroom = b.deployableHeadroomBytes ?? 0n;
      return aHeadroom < bHeadroom ? -1 : aHeadroom > bHeadroom ? 1 : 0;
    })[0];
    const selected = denied ?? mostConstrained;
    if (!selected) {
      return { usable: false, reason: "node capacity decision is unavailable" };
    }

    const decision: HybridNodeDecision = {
      ...selected,
      reason:
        "node " +
        selected.nodeId +
        ": " +
        selected.reason,
    };
    return {
      usable: true,
      decision,
      predictions,
      requestedPredictedBytes,
      reason: denied
        ? decision.reason
        : "all schedulable nodes preserve the Hybrid physical safety reserve",
    };
  }

  async diagnostics() {
    await this.restorePolicy();
    const state = await this.prisma.workerReconciliationState.findFirst({
      where: { key: "capacityTelemetry" },
      orderBy: { updatedAt: "desc" },
      select: {
        lastResult: true,
        lastCompletedAt: true,
        lastSuccessAt: true,
        lastFailureAt: true,
        lastError: true,
      },
    });
    const result =
      state?.lastResult &&
      typeof state.lastResult === "object" &&
      !Array.isArray(state.lastResult)
        ? (state.lastResult as Record<string, unknown>)
        : {};
    // Published diagnostic values are historical, not permission to deploy.
    const policy = this.policy();
    const evidence = this.parseAdmissionEvidence(result.admissionEvidence);
    const age = state?.lastSuccessAt ? Date.now() - state.lastSuccessAt.getTime() : Infinity;
    const fresh = age >= 0 && age <= policy.maxTelemetryAgeSeconds * 1000 &&
      evidence !== null && evidence.nodes.length > 0 &&
      evidence.nodes.every(node => {
        const nodeAge = Date.now() - Date.parse(node.observedAt);
        return nodeAge >= 0 && nodeAge <= policy.maxTelemetryAgeSeconds * 1000;
      });
    return {
      ...result,
      telemetryFresh: fresh,
      policy: this.policyService.serialize(policy),
      telemetryState: state
        ? {
            lastCompletedAt: state.lastCompletedAt,
            lastSuccessAt: state.lastSuccessAt,
            lastFailureAt: state.lastFailureAt,
            lastError: state.lastError,
          }
        : null,
    };
  }

  async publishDiagnostics(workerId: string, replicaCoverage?: ReplicaCoverage) {
    const startedAt = new Date();
    try {
      const diagnostics = await this.localDiagnostics(replicaCoverage);
      const completedAt = new Date();
      const lastResult = this.jsonValue(diagnostics);
      await this.prisma.workerReconciliationState.upsert({
        where: {
          workerId_key: {
            workerId,
            key: "capacityTelemetry",
          },
        },
        create: {
          workerId,
          key: "capacityTelemetry",
          lastStartedAt: startedAt,
          lastCompletedAt: completedAt,
          lastSuccessAt: completedAt,
          lastDurationMs: Math.max(
            0,
            completedAt.getTime() - startedAt.getTime(),
          ),
          lastResult,
          successCount: 1,
          failureCount: 0,
        },
        update: {
          lastStartedAt: startedAt,
          lastCompletedAt: completedAt,
          lastSuccessAt: completedAt,
          lastDurationMs: Math.max(
            0,
            completedAt.getTime() - startedAt.getTime(),
          ),
          lastResult,
          lastError: null,
          successCount: { increment: 1 },
        },
      });
      return diagnostics;
    } catch (error) {
      await this.invalidatePublishedAdmissionEvidence(workerId, error, startedAt);
      throw error;
    }
  }

  private async localDiagnostics(replicaCoverage?: ReplicaCoverage) {
    const policy = this.policy();
    const [runningApps, activeDeployments, latestNodes, observationCount] =
      await Promise.all([
        this.prisma.singleApp.findMany({
          where: {
            OR: [
              { runtimeState: "Running", pendingDeletion: false, appGroup: { runtimeState: "Running" } },
              { actualReplicas: { gt: 0 } },
            ],
          },
          select: {
            id: true,
            name: true,
            memoryBytes: true,
            actualReplicas: true,
            desiredReplicas: true,
            appGroupId: true,
          },
        }),
        this.prisma.appGroupDeployment.findMany({
          where: {
            status: { in: ["Deploying", "RollingBack"] },
            phase: {
              in: [
                "PreparingArtifacts",
                "GeneratingStack",
                "ApplyingStack",
                "WaitingForRollout",
                "Cleanup",
                "RollingBack",
              ],
            },
          },
          select: { id: true, appGroupId: true, version: true },
        }),
        this.store.latestNodes(),
        this.store.observationCount(),
      ]);

    // The draft memory field can differ from the last deployed allocation.
    // Use the successful stack snapshot for predictions, retaining the larger
    // value when the inventory is uncertain.
    const deployedLimits = new Map<string, bigint>();
    const generations = new Map<string, { key: string; completedAt: number }>();
    const groupIds = [...new Set(runningApps.map(app => app.appGroupId).filter(Boolean))];
    if (groupIds.length > 0) {
      const deployments = await this.prisma.appGroupDeployment.findMany({
        where: { appGroupId: { in: groupIds }, status: { in: ["Succeeded", "RolledBack"] } },
        orderBy: { version: "desc" },
        select: { appGroupId: true, version: true, completedAt: true, status: true, rollbackTargetVersion: true, stackConfig: true },
      });
      const seen = new Set<string>();
      for (const deployment of deployments) {
        if (seen.has(deployment.appGroupId)) continue;
        seen.add(deployment.appGroupId);
        const artifact = deployment.status === "RolledBack"
          ? deployments.find(row => row.appGroupId === deployment.appGroupId && row.version === deployment.rollbackTargetVersion && row.status === "Succeeded")
          : deployment;
        if (!artifact?.stackConfig) continue;
        try {
          const snapshot = JSON.parse(artifact.stackConfig) as CapacityDeploymentSnapshot;
          if (snapshot.appGroup.id !== deployment.appGroupId) continue;
          for (const app of snapshot.singleApps) {
            if (app.id && /^\d+$/.test(app.resources.memoryBytes)) {
              deployedLimits.set(app.id, BigInt(app.resources.memoryBytes));
              if (deployment.completedAt) generations.set(app.id, {
                key: `${deployment.appGroupId}:${deployment.version}:${deployment.completedAt.toISOString()}`,
                completedAt: deployment.completedAt.getTime(),
              });
            }
          }
        } catch {
          // Missing or malformed snapshots must not suppress existing limits.
        }
      }
    }
    const limitFor = (app: { id: string; memoryBytes: bigint }) => {
      const deployed = deployedLimits.get(app.id);
      return deployed !== undefined && deployed > app.memoryBytes ? deployed : app.memoryBytes;
    };

    const historySince =
      Date.now() - policy.rareEventRetentionDays * 86_400_000;
    const histories = new Map<string, MemoryObservation[]>(
      await Promise.all(
        runningApps.map(async (app) => [
          app.id,
          await this.store.appHistory(app.id, historySince),
        ] as const),
      ),
    );
    const predictions = runningApps.map((app) => {
      const hard =
        limitFor(app) *
        BigInt(Math.max(0, app.actualReplicas || app.desiredReplicas));
      return predictAppMemory(
        app.id,
        histories.get(app.id) ?? [],
        hard,
        policy,
      );
    });
    const sampledReplicaCounts = new Map<string, number>();
    // A drifting app has incomplete replica coverage in the current census;
    // reusing its historical prediction would keep discounted demand despite
    // unknown coverage, so force the hard-limit fallback for this cycle while
    // preserving recent OOM evidence for the enlarged safety reserve.
    const driftingSet = new Set(replicaCoverage?.driftingAppIds ?? []);
    const admissionPredictions = runningApps.map((app, index) => {
      if (driftingSet.has(app.id)) {
        // Reserve the larger of the database count and the authenticated
        // census count so an extra observed container is never discounted
        // back down to a stale database value.
        const dbReplicas = Math.max(0, app.actualReplicas || app.desiredReplicas);
        const observedReplicas = replicaCoverage?.observedReplicaCounts[app.id] ?? 0;
        const replicas = dbReplicas > observedReplicas ? dbReplicas : observedReplicas;
        sampledReplicaCounts.set(app.id, replicas);
        return {
          appId: app.id,
          predictedBytes: limitFor(app) * BigInt(replicas),
          confidence: 0,
          recentOomEvents: predictions[index]?.recentOomEvents ?? 0n,
        };
      }
      const generation = generations.get(app.id);
      if (!generation) return null;
      const history = (histories.get(app.id) ?? []).filter(sample => Date.parse(sample.observedAt) > generation.completedAt);
      const latestSample = [...history].sort(
        (left, right) =>
          Date.parse(right.observedAt) - Date.parse(left.observedAt),
      )[0];
      const sampleAgeMs = latestSample
        ? Date.now() - Date.parse(latestSample.observedAt)
        : Number.NaN;
      const replicas = latestSample?.replicaCount;
      if (
        replicas === undefined ||
        !Number.isSafeInteger(replicas) ||
        replicas <= 0 ||
        !Number.isFinite(sampleAgeMs) ||
        sampleAgeMs < 0 ||
        sampleAgeMs > policy.maxTelemetryAgeSeconds * 1000
      ) {
        return null;
      }
      sampledReplicaCounts.set(app.id, replicas);
      return predictAppMemory(
        app.id,
        history,
        limitFor(app) * BigInt(replicas),
        policy,
      );
    });

    const nodeWindowSince =
      Date.now() - policy.predictionWindowDays * 86_400_000;
    let nodeP99 = 0n;
    const admissionNodes: Array<Record<string, unknown>> = [];
    for (const node of latestNodes) {
      const history = await this.store.nodeHistory(node.nodeId, nodeWindowSince);
      const sorted = history
        .map((item) => item.memoryCurrentBytes)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const p99 =
        sorted.length === 0
          ? node.memoryCurrentBytes
          : sorted[
              Math.min(
                sorted.length - 1,
                Math.ceil(sorted.length * 0.99) - 1,
              )
            ];
      if (p99 > nodeP99) nodeP99 = p99;
      if (
        node.nodeMemoryAvailableBytes !== undefined &&
        node.nodeMemoryTotalBytes !== undefined
      ) {
        admissionNodes.push({
          nodeId: node.nodeId,
          observedAt: node.observedAt,
          memoryCurrentBytes: node.memoryCurrentBytes.toString(),
          memoryAvailableBytes: node.nodeMemoryAvailableBytes.toString(),
          memoryTotalBytes: node.nodeMemoryTotalBytes.toString(),
          memoryPsiSomeAvg10: node.memoryPsiSomeAvg10,
          memoryPsiFullAvg10: node.memoryPsiFullAvg10,
          p99Bytes: p99.toString(),
          sampleCount: history.length,
        });
      }
    }

    const hardLimitBytes = runningApps.reduce(
      (sum, app) =>
        sum +
        limitFor(app) *
          BigInt(Math.max(0, app.actualReplicas || app.desiredReplicas)),
      0n,
    );
    const predictedDemandBytes = predictions.reduce(
      (sum, item) => sum + item.predictedBytes,
      0n,
    );
    const physicalMemoryTotalBytes = latestNodes.reduce(
      (sum, item) => sum + (item.nodeMemoryTotalBytes ?? 0n),
      0n,
    );
    const physicalMemoryAvailableBytes = latestNodes.reduce(
      (sum, item) => sum + (item.nodeMemoryAvailableBytes ?? 0n),
      0n,
    );
    const reserveFor = (node: MemoryObservation) => {
      const total = node.nodeMemoryTotalBytes ?? 0n;
      const percentage =
        total * BigInt(policy.nodeSafetyBufferPercent) / 100n;
      return percentage > policy.minimumSystemReserveBytes
        ? percentage
        : policy.minimumSystemReserveBytes;
    };
    const safetyReserveBytes = latestNodes.reduce(
      (sum, node) => sum + reserveFor(node),
      0n,
    );
    const minimumNodeHeadroomBytes =
      latestNodes.length === 0
        ? 0n
        : latestNodes.reduce<bigint | undefined>((minimum, node) => {
            const available = node.nodeMemoryAvailableBytes ?? 0n;
            const reserve = reserveFor(node);
            const headroom = available > reserve ? available - reserve : 0n;
            return minimum === undefined || headroom < minimum
              ? headroom
              : minimum;
          }, undefined) ?? 0n;
    const latestNode = [...latestNodes].sort(
      (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
    )[0];

    const coverage = replicaCoverage ?? {
      missingReplicaCount: 0,
      unexpectedReplicaCount: 0,
      unknownAppCount: 0,
      driftingAppIds: [],
      observedReplicaCounts: {},
    };
    const replicaDrift =
      coverage.missingReplicaCount > 0 ||
      coverage.unexpectedReplicaCount > 0 ||
      coverage.unknownAppCount > 0;
    return {
      policy: this.policyService.serialize(policy),
      admissionMode: policy.mode,
      replicaCoverage: coverage,
      ...(replicaDrift
        ? { reasonCode: "IncompleteReplicaCoverageCheckLegacyLabels" }
        : {}),
      latestNode: latestNode
        ? this.serializeObservation(latestNode)
        : null,
      nodes: latestNodes.map((item) => this.serializeObservation(item)),
      physicalMemoryTotalBytes: physicalMemoryTotalBytes.toString(),
      physicalMemoryAvailableBytes: physicalMemoryAvailableBytes.toString(),
      minimumNodeHeadroomBytes: minimumNodeHeadroomBytes.toString(),
      nodePredictedP99Bytes: nodeP99.toString(),
      hardLimitBytes: hardLimitBytes.toString(),
      predictedDemandBytes: predictedDemandBytes.toString(),
      safetyReserveBytes: safetyReserveBytes.toString(),
      activeDeploymentReservations: activeDeployments.map((deployment) => ({
        deploymentId: deployment.id,
        appGroupId: deployment.appGroupId,
        version: deployment.version,
      })),
      admissionEvidence: {
        generatedAt: new Date().toISOString(),
        nodes: admissionNodes,
        apps: runningApps.flatMap((app, index) => {
          const replicas = sampledReplicaCounts.get(app.id) ?? 0;
          const prediction = admissionPredictions[index];
          if (replicas <= 0 || !prediction) return [];
          return [{
            appId: app.id,
            generation: generations.get(app.id)?.key,
            replicas,
            hardLimitBytes: (
              limitFor(app) * BigInt(replicas)
            ).toString(),
            predictedBytes: prediction.predictedBytes.toString(),
            confidence: prediction.confidence,
            recentOomEvents: prediction.recentOomEvents.toString(),
          }];
        }),
      },
      observations: observationCount.toString(),
      predictions: predictions.map((item) => ({
        ...item,
        currentBytes: item.currentBytes.toString(),
        averageBytes: item.averageBytes.toString(),
        p95Bytes: item.p95Bytes.toString(),
        p99Bytes: item.p99Bytes.toString(),
        max7dBytes: item.max7dBytes.toString(),
        max30dBytes: item.max30dBytes.toString(),
        max90dBytes: item.max90dBytes.toString(),
        startupPeakBytes: item.startupPeakBytes.toString(),
        predictedBytes: item.predictedBytes.toString(),
        recentOomEvents: item.recentOomEvents.toString(),
      })),
    };
  }

  private async schedulableNodeIds() {
    const rows = await this.prisma.remoteLocation.findMany({
      where: {
        status: "Ready",
        availability: "Active",
        maintenance: false,
        health: { in: ["Healthy", "Degraded"] },
      },
      select: { swarmNodeId: true },
      orderBy: { swarmNodeId: "asc" },
    });
    const nodeIds = rows.map((row) => row.swarmNodeId);
    if (
      nodeIds.length < 1 ||
      new Set(nodeIds).size !== nodeIds.length
    ) {
      throw new Error("schedulable Swarm node identity inventory is unavailable");
    }
    return nodeIds;
  }

  async invalidatePublishedAdmissionEvidence(
    workerId: string,
    error: unknown,
    startedAt = new Date(),
  ) {
    const completedAt = new Date();
    const lastError =
      error instanceof Error ? error.message : "Unknown capacity telemetry error";
    const lastResult = this.jsonValue({
      unavailable: true,
      reason: lastError,
      reasonCode: "TelemetryUnavailable",
      admissionEvidence: null,
    });
    // Persist the failure even on a fresh instance with no previously published sample.
    // An absent diagnostics row must never make missing capacity telemetry appear healthy.
    await this.prisma.workerReconciliationState.upsert({
      where: { workerId_key: { workerId, key: "capacityTelemetry" } },
      create: {
        workerId,
        key: "capacityTelemetry",
        lastStartedAt: startedAt,
        lastCompletedAt: completedAt,
        lastFailureAt: completedAt,
        lastDurationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
        lastResult,
        lastError,
        failureCount: 1,
      },
      update: {
        lastStartedAt: startedAt,
        lastCompletedAt: completedAt,
        lastFailureAt: completedAt,
        lastDurationMs: Math.max(
          0,
          completedAt.getTime() - startedAt.getTime(),
        ),
        lastResult,
        lastError,
        failureCount: { increment: 1 },
      },
    });
  }

  private incrementalPrediction(
    snapshot: CapacityDeploymentSnapshot,
    currentByApp: Map<string, RunningAppCapacity>,
    evidenceByApp: Map<string, AdmissionAppEvidence>,
    currentPredictionByApp: Map<string, bigint>,
    runtimeStart = false,
  ) {
    if (snapshot.appGroup.runtimeState !== "Running") return 0n;
    let increment = 0n;
    for (const app of snapshot.singleApps) {
      if (
        app.runtimeState !== "Running" ||
        app.desiredReplicas <= 0
      ) {
        continue;
      }
      const targetReplicas = Math.max(0, app.desiredReplicas);
      const targetHard =
        BigInt(app.resources.memoryBytes) * BigInt(targetReplicas);
      if (!app.id) {
        increment += targetHard;
        continue;
      }

      const current = currentByApp.get(app.id);
      if (!current) {
        increment += targetHard;
        continue;
      }
      if (!runtimeStart && (!app.name || !current.serviceName ||
          app.name.replaceAll("-", "_") !== current.serviceName.replaceAll("-", "_") ||
          current.reverseStopFirst !== true)) {
        // Reserve the entire incoming stack plus any old allocation not
        // already covered by its baseline prediction. This bounds reverse
        // overlap even when the previous hard limit exceeds the candidate.
        const baseline = currentPredictionByApp.get(app.id) ?? current.hardLimitBytes;
        increment += targetHard + (current.hardLimitBytes > baseline ? current.hardLimitBytes - baseline : 0n);
        continue;
      }
      const baseline =
        currentPredictionByApp.get(app.id) ?? current.hardLimitBytes;
      const observed = evidenceByApp.get(app.id);
      const target = observed
        ? this.scalePrediction(
            observed.predictedBytes,
            observed.replicas,
            targetReplicas,
            targetHard,
          )
        : targetHard;
      // Historical observations cannot predict consumption enabled by a
      // newly increased per-replica limit. Reserve that additional limit
      // conservatively, without counting existing predicted usage twice.
      const currentUnit = current.hardLimitBytes / BigInt(Math.max(1, current.replicas));
      const targetUnit = BigInt(app.resources.memoryBytes);
      const limitGrowth = targetUnit > currentUnit
        ? (targetUnit - currentUnit) * BigInt(targetReplicas)
        : 0n;
      const predictedGrowth = target > baseline ? target - baseline : 0n;
      const growth = predictedGrowth > limitGrowth ? predictedGrowth : limitGrowth;
      // Explicit start-first may overlap old and new tasks. Reserve the
      // incoming batch at the hard limit, in addition to steady-state growth.
      // Runtime-start snapshots are handled separately by the caller.
      const parallelism = app.updatePolicy?.parallelism;
      const overlap = !runtimeStart && app.updatePolicy?.order === "start-first"
        ? Math.min(current.replicas, targetReplicas,
            typeof parallelism === "number" && Number.isSafeInteger(parallelism) && parallelism > 0
              ? parallelism : targetReplicas)
        : 0;
      increment += growth + BigInt(overlap) * BigInt(app.resources.memoryBytes);
    }
    return increment;
  }

  private scalePrediction(
    predictedBytes: bigint,
    observedReplicas: number,
    targetReplicas: number,
    targetHardLimitBytes: bigint,
  ) {
    if (targetReplicas <= 0 || targetHardLimitBytes <= 0n) return 0n;
    if (
      observedReplicas <= 0 ||
      !Number.isSafeInteger(observedReplicas) ||
      predictedBytes <= 0n
    ) {
      return targetHardLimitBytes;
    }
    const divisor = BigInt(observedReplicas);
    const scaled =
      (predictedBytes * BigInt(targetReplicas) + divisor - 1n) / divisor;
    return scaled > targetHardLimitBytes ? targetHardLimitBytes : scaled;
  }

  private async persistedAdmissionEvidence(
    policy: CapacityPolicy,
  ): Promise<AdmissionEvidence | null> {
    const state = await this.prisma.workerReconciliationState.findFirst({
      where: { key: "capacityTelemetry" },
      orderBy: { updatedAt: "desc" },
      select: { lastResult: true, lastSuccessAt: true },
    });
    const successAt = state?.lastSuccessAt?.getTime();
    const snapshotAgeMs =
      successAt === undefined ? Number.NaN : Date.now() - successAt;
    if (
      !Number.isFinite(snapshotAgeMs) ||
      snapshotAgeMs < 0 ||
      snapshotAgeMs > policy.maxTelemetryAgeSeconds * 1000
    ) {
      return null;
    }
    if (
      !state?.lastResult ||
      typeof state.lastResult !== "object" ||
      Array.isArray(state.lastResult)
    ) {
      return null;
    }
    return this.parseAdmissionEvidence(
      (state.lastResult as Record<string, unknown>).admissionEvidence,
    );
  }

  private parseAdmissionEvidence(value: unknown): AdmissionEvidence | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const root = value as Record<string, unknown>;
    if (
      typeof root.generatedAt !== "string" ||
      !Number.isFinite(Date.parse(root.generatedAt)) ||
      !Array.isArray(root.nodes) ||
      !Array.isArray(root.apps) ||
      root.nodes.length > 128 ||
      root.apps.length > 10_000
    ) {
      return null;
    }

    const decimal = (item: unknown): item is string =>
      typeof item === "string" && /^\d+$/.test(item);
    const finiteNonNegative = (item: unknown): item is number =>
      typeof item === "number" && Number.isFinite(item) && item >= 0;
    const nodes: AdmissionNodeEvidence[] = [];
    const nodeIds = new Set<string>();
    for (const raw of root.nodes) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const node = raw as Record<string, unknown>;
      if (
        typeof node.nodeId !== "string" ||
        node.nodeId.length < 1 ||
        node.nodeId.length > 128 ||
        nodeIds.has(node.nodeId) ||
        typeof node.observedAt !== "string" ||
        !Number.isFinite(Date.parse(node.observedAt)) ||
        !decimal(node.memoryCurrentBytes) ||
        !decimal(node.memoryAvailableBytes) ||
        !decimal(node.memoryTotalBytes) ||
        !decimal(node.p99Bytes) ||
        !Number.isSafeInteger(node.sampleCount) ||
        Number(node.sampleCount) < 0 ||
        (node.memoryPsiSomeAvg10 !== undefined &&
          !finiteNonNegative(node.memoryPsiSomeAvg10)) ||
        (node.memoryPsiFullAvg10 !== undefined &&
          !finiteNonNegative(node.memoryPsiFullAvg10))
      ) {
        return null;
      }
      const memoryTotalBytes = BigInt(node.memoryTotalBytes);
      const memoryAvailableBytes = BigInt(node.memoryAvailableBytes);
      if (
        memoryTotalBytes <= 0n ||
        memoryAvailableBytes > memoryTotalBytes
      ) {
        return null;
      }
      nodeIds.add(node.nodeId);
      nodes.push({
        nodeId: node.nodeId,
        observedAt: node.observedAt,
        memoryCurrentBytes: BigInt(node.memoryCurrentBytes),
        memoryAvailableBytes,
        memoryTotalBytes,
        memoryPsiSomeAvg10:
          typeof node.memoryPsiSomeAvg10 === "number"
            ? node.memoryPsiSomeAvg10
            : undefined,
        memoryPsiFullAvg10:
          typeof node.memoryPsiFullAvg10 === "number"
            ? node.memoryPsiFullAvg10
            : undefined,
        p99Bytes: BigInt(node.p99Bytes),
        sampleCount: Number(node.sampleCount),
      });
    }

    const apps: AdmissionAppEvidence[] = [];
    const appIds = new Set<string>();
    for (const raw of root.apps) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const app = raw as Record<string, unknown>;
      if (
        typeof app.appId !== "string" ||
        app.appId.length < 1 ||
        app.appId.length > 160 ||
        appIds.has(app.appId) ||
        !Number.isSafeInteger(app.replicas) ||
        Number(app.replicas) <= 0 ||
        !decimal(app.hardLimitBytes) ||
        !decimal(app.predictedBytes) ||
        typeof app.confidence !== "number" ||
        !Number.isFinite(app.confidence) ||
        app.confidence < 0 ||
        app.confidence > 1 ||
        !decimal(app.recentOomEvents)
      ) {
        return null;
      }
      const hardLimitBytes = BigInt(app.hardLimitBytes);
      const predictedBytes = BigInt(app.predictedBytes);
      if (predictedBytes > hardLimitBytes) return null;
      appIds.add(app.appId);
      apps.push({
        appId: app.appId,
        generation: typeof app.generation === "string" && app.generation.length <= 256 ? app.generation : undefined,
        replicas: Number(app.replicas),
        hardLimitBytes,
        predictedBytes,
        confidence: app.confidence,
        recentOomEvents: BigInt(app.recentOomEvents),
      });
    }

    return {
      generatedAt: root.generatedAt,
      nodes,
      apps,
    };
  }

  private jsonValue(value: unknown): Prisma.InputJsonValue {
    const normalized = JSON.parse(JSON.stringify(value)) as unknown;
    return normalized as Prisma.InputJsonValue;
  }

  private serializeObservation(point: MemoryObservation) {
    return {
      ...point,
      memoryCurrentBytes: point.memoryCurrentBytes.toString(),
      memoryPeakBytes: point.memoryPeakBytes.toString(),
      oomEvents: point.oomEvents.toString(),
      nodeMemoryAvailableBytes:
        point.nodeMemoryAvailableBytes?.toString() ?? null,
      nodeMemoryTotalBytes: point.nodeMemoryTotalBytes?.toString() ?? null,
      startupPeakBytes: point.startupPeakBytes?.toString() ?? null,
    };
  }
}

@Injectable()
export class CapacityTelemetryReconcilerService
  implements OnModuleInit, OnModuleDestroy
{
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastCollectedAt = 0;
  private readonly logger = new Logger(
    CapacityTelemetryReconcilerService.name,
  );

  constructor(
    private readonly telemetry: CapacityTelemetryService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    void this.telemetry.restorePolicy().then(() => this.collect(true));
    if (this.oneShot()) return;
    this.timer = setInterval(() => void this.collect(false), 10_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async collect(force = false) {
    if (this.running) return;
    this.running = true;
    const startedAt = new Date();
    const workerId =
      this.config.get<string>("WORKER_ID", "production-worker") ??
      "production-worker";
    let publicationStarted = false;
    try {
      await this.telemetry.restorePolicy();
      const intervalMs =
        this.telemetry.policy().telemetryIntervalSeconds * 1000;
      if (!force && Date.now() - this.lastCollectedAt < intervalMs) return;
      const { replicaCoverage } = await this.telemetry.observeNow();
      publicationStarted = true;
      await this.telemetry.publishDiagnostics(workerId, replicaCoverage);
      this.lastCollectedAt = Date.now();
    } catch (error) {
      if (!publicationStarted) {
        await this.telemetry
          .invalidatePublishedAdmissionEvidence(workerId, error, startedAt)
          .catch((invalidationError) => {
            this.logger.warn(
              "Capacity telemetry invalidation failed: " +
                (invalidationError instanceof Error
                  ? invalidationError.message
                  : "unknown error"),
            );
          });
      }
      this.logger.warn(
        "Capacity telemetry collection failed: " +
          (error instanceof Error ? error.message : "unknown error"),
      );
    } finally {
      this.running = false;
    }
  }

  private oneShot() {
    return ["1", "true", "yes", "on"].includes(
      (this.config.get<string>("WORKER_ONCE") ?? "")
        .trim()
        .toLowerCase(),
    );
  }
}
