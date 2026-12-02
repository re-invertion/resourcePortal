import { describe, expect, it, vi } from "vitest";
import { CapacityPolicyService } from "./capacity-policy.service";
import {
  CapacityTelemetryReconcilerService,
  CapacityTelemetryService,
} from "./capacity-telemetry.service";
import type { MemoryObservation } from "./capacity-hybrid.logic";

const GiB = 1024n * 1024n * 1024n;
const nodeA = "ku2gbq2sm1b2khra543dtyxfg";
const nodeB = "pu2gbq2sm1b2khra543dtyxfh";
const nodeC = "ru2gbq2sm1b2khra543dtyxfj";

class MemoryStore {
  points: MemoryObservation[] = [];

  append(points: MemoryObservation[]) {
    this.points.push(...points);
    return Promise.resolve();
  }

  latestNodes() {
    const latest = new Map<string, MemoryObservation>();
    for (const point of this.points) {
      if (point.appId !== undefined) continue;
      latest.set(point.nodeId, point);
    }
    return Promise.resolve([...latest.values()]);
  }

  appHistory(appId: string, sinceMs: number) {
    return Promise.resolve(
      this.points.filter(
        (point) =>
          point.appId === appId && Date.parse(point.observedAt) >= sinceMs,
      ),
    );
  }

  nodeHistory(nodeId: string, sinceMs: number) {
    return Promise.resolve(
      this.points.filter(
        (point) =>
          point.nodeId === nodeId &&
          point.appId === undefined &&
          Date.parse(point.observedAt) >= sinceMs,
      ),
    );
  }

  observationCount() {
    return Promise.resolve(BigInt(this.points.length));
  }
}

function report(
  swarmNodeId: string,
  availableGiB: number,
  currentGiB: number,
) {
  return {
    status: "Observed" as const,
    swarmNodeId,
    memoryTotalBytes: (32n * GiB).toString(),
    memoryAvailableBytes: (BigInt(availableGiB) * GiB).toString(),
    memoryPsiSomeAvg10: 0,
    memoryPsiFullAvg10: 0,
    containers:
      currentGiB > 0
        ? [
            {
              id: Buffer.from(swarmNodeId, "utf8")
                .toString("hex")
                .slice(0, 12)
                .padEnd(12, "a"),
              appId: "existing-app",
              startedAt: new Date(Date.now() - 86_400_000).toISOString(),
              memoryCurrentBytes: (BigInt(currentGiB) * GiB).toString(),
              memoryPeakBytes: (BigInt(currentGiB) * GiB).toString(),
              oomEvents: "0",
            },
          ]
        : [],
  };
}

function snapshot(
  memoryGiB = 2,
  appId = "new-app",
  desiredReplicas = 1,
) {
  return {
    appGroup: {
      id: "group-new",
      tenantId: "tenant-new",
      runtimeState: "Running",
    },
    singleApps: [
      {
        id: appId,
        name: appId,
        runtimeState: "Running",
        desiredReplicas,
        resources: {
          cpu: "1",
          memoryBytes: (BigInt(memoryGiB) * GiB).toString(),
        },
        volumes: [],
      },
    ],
  };
}

function appEvidence(
  appId = "existing-app",
  replicas = 1,
  hardGiB = 2,
  predictedGiB = 1,
) {
  return {
    appId,
    generation: "test-generation",
    replicas,
    hardLimitBytes: (BigInt(hardGiB) * GiB).toString(),
    predictedBytes: (BigInt(predictedGiB) * GiB).toString(),
    confidence: 1,
    recentOomEvents: "0",
  };
}

function publishedEvidence(
  reports: ReturnType<typeof report>[],
  apps: ReturnType<typeof appEvidence>[] = [],
  ageMs = 0,
) {
  const observedAt = new Date(Date.now() - ageMs).toISOString();
  return {
    generatedAt: observedAt,
    nodes: reports.map((item) => ({
      nodeId: item.swarmNodeId,
      observedAt,
      memoryCurrentBytes: item.containers
        .reduce(
          (sum, container) => sum + BigInt(container.memoryCurrentBytes),
          0n,
        )
        .toString(),
      memoryAvailableBytes: item.memoryAvailableBytes,
      memoryTotalBytes: item.memoryTotalBytes,
      memoryPsiSomeAvg10: item.memoryPsiSomeAvg10,
      memoryPsiFullAvg10: item.memoryPsiFullAvg10,
      p99Bytes: item.containers
        .reduce(
          (sum, container) => sum + BigInt(container.memoryCurrentBytes),
          0n,
        )
        .toString(),
      sampleCount: 100_000,
    })),
    apps,
  };
}

function admissionService(
  reports: ReturnType<typeof report>[],
  apps: ReturnType<typeof appEvidence>[] = [],
  ageMs = 0,
) {
  const config = {
    get: (_key: string, fallback?: unknown) => fallback,
  };
  const policy = new CapacityPolicyService(config as never);
  const localStore = {
    latestNodes: vi.fn(() =>
      Promise.reject(new Error("API must not read worker JSONL")),
    ),
    appHistory: vi.fn(() =>
      Promise.reject(new Error("API must not read worker JSONL")),
    ),
    nodeHistory: vi.fn(() =>
      Promise.reject(new Error("API must not read worker JSONL")),
    ),
    append: vi.fn(() =>
      Promise.reject(new Error("API must not write worker JSONL")),
    ),
  };
  const lastResult = {
    admissionEvidence: publishedEvidence(reports, apps, ageMs),
  };
  const prisma = {
    workerReconciliationState: {
      findFirst: vi.fn((query: { where?: { key?: string } }) =>
        Promise.resolve(
          query.where?.key === "capacityTelemetry"
            ? {
                lastResult,
                lastSuccessAt: new Date(Date.now() - ageMs),
              }
            : null,
        ),
      ),
    },
  };
  const nodeProbe = {
    collect: vi.fn(() =>
      Promise.reject(new Error("API must not probe Swarm nodes directly")),
    ),
  };
  return {
    telemetry: new CapacityTelemetryService(
      localStore as never,
      policy,
      prisma as never,
      nodeProbe as never,
    ),
    localStore,
    nodeProbe,
  };
}

describe("Hybrid admission from worker-published telemetry", () => {
  it("admits without reading or writing the worker JSONL from the API path", async () => {
    const { telemetry, localStore, nodeProbe } = admissionService([
      report(nodeA, 20, 5),
      report(nodeB, 18, 6),
    ]);
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot() as never,
      runningApps: [],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA, nodeB],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.decision.allowed).toBe(true);
    expect(localStore.latestNodes).not.toHaveBeenCalled();
    expect(localStore.append).not.toHaveBeenCalled();
    expect(nodeProbe.collect).not.toHaveBeenCalled();
  });

  it("falls back instead of guessing when one schedulable node has no fresh report", async () => {
    const { telemetry } = admissionService([report(nodeA, 20, 5)]);
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot() as never,
      runningApps: [],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA, nodeB],
    });
    expect(result).toMatchObject({ usable: false });
    if (result.usable) return;
    expect(result.reason).toContain("does not cover every schedulable");
  });

  it("does not let an unschedulable reporting node substitute for a missing schedulable node", async () => {
    const { telemetry } = admissionService([
      report(nodeA, 20, 5),
      report(nodeB, 18, 6),
    ]);
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot() as never,
      runningApps: [],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA, nodeC],
    });
    expect(result).toMatchObject({ usable: false });
    if (result.usable) return;
    expect(result.reason).toContain("does not cover every schedulable");
  });

  it.each([0, 120_000])("evaluates stopped GPU assignment without charging stopped replicas (#533, age=%s)", async age => {
    const { telemetry } = admissionService(
      [{ ...report(nodeA, 44, 5), memoryTotalBytes: "67417341952" }],
      [appEvidence("existing-app", 1, 10, 5)], age,
    );
    const candidate = snapshot(10, "existing-app");
    const result = await telemetry.evaluateAdmission({
      snapshot: { ...candidate, singleApps: [
        { ...candidate.singleApps[0], updatePolicy: { order: "stop-first" } },
        { ...snapshot(24, "hermes").singleApps[0], runtimeState: "Stopped",
          resources: { cpu: "5", memoryBytes: String(24n * GiB), gpu: 1 } },
      ] } as never,
      runningApps: [{ appId: "existing-app", serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation", hardLimitBytes: 10n * GiB, replicas: 1 }],
      inFlightSnapshots: [], schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(age === 0);
    if (result.usable) {
      expect(result.requestedPredictedBytes).toBe(0n);
      expect(result.decision.allowed).toBe(true);
    } else expect(result.reason).toContain("fresh worker-published");
  });

  it.each(["stop-first", "start-first"] as const)("accounts two existing 2 GiB services in an image rollout (#534, %s)", async order => {
    const { telemetry } = admissionService(
      [{ ...report(nodeA, 44, 2), memoryTotalBytes: "67417341952" }],
      [appEvidence("wrapper", 1, 2, 1), appEvidence("browser", 1, 2, 1)],
    );
    const candidate = snapshot(2, "wrapper");
    const result = await telemetry.evaluateAdmission({
      snapshot: { ...candidate, singleApps: ["wrapper", "browser"].map(id => ({
        ...candidate.singleApps[0], id, name: id, updatePolicy: { order, parallelism: 1 },
      })) } as never,
      runningApps: ["wrapper", "browser"].map(appId => ({ appId, serviceName: appId, reverseStopFirst: true, generation: "test-generation", hardLimitBytes: 2n * GiB, replicas: 1 })),
      inFlightSnapshots: [], schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(order === "stop-first" ? 0n : 4n * GiB);
    expect(result.decision.allowed).toBe(true);
  });

  it.each(["rename", "reverse-start-first"] as const)("reserves overlap for %s in candidate and in-flight", async scenario => {
    const { telemetry } = admissionService([report(nodeA, 24, 1)], [appEvidence()]);
    const candidate = snapshot(2, "existing-app");
    if (scenario === "rename") candidate.singleApps[0].name = "renamed";
    const result = await telemetry.evaluateAdmission({
      snapshot: candidate as never,
      runningApps: [{ appId: "existing-app", serviceName: "existing-app", reverseStopFirst: scenario !== "reverse-start-first", generation: "test-generation", hardLimitBytes: 2n * GiB, replicas: 1 }],
      inFlightSnapshots: [candidate as never], schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(3n * GiB);
    expect(result.decision.inFlightPredictedBytes).toBe(3n * GiB);
  });

  it.each([2, 4])("retains growth after success with prior-generation evidence and %s GiB limit", async hardGiB => {
    const { telemetry } = admissionService([report(nodeA, 24, 1)], [appEvidence()]);
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot(1) as never,
      runningApps: [{ appId: "existing-app", serviceName: "existing-app", reverseStopFirst: true, generation: "next-generation", hardLimitBytes: BigInt(hardGiB) * GiB, replicas: 1 }],
      inFlightSnapshots: [], schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.decision.predictedExistingGrowthBytes).toBe(BigInt(hardGiB - 1) * GiB);
  });

  it("reserves restoration of stopped or removed apps for candidate and concurrent rollback", async () => {
    const { telemetry } = admissionService([report(nodeA, 24, 0)], []);
    const previous = snapshot(4, "removed-app");
    const target = { ...previous, singleApps: [] };
    const result = await telemetry.evaluateAdmission({
      snapshot: target,
      rollbackSnapshot: previous as never,
      runningApps: [],
      inFlightSnapshots: [{ ...target, rollbackSnapshot: previous } as never],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(4n * GiB);
    expect(result.decision.inFlightPredictedBytes).toBe(4n * GiB);
  });

  it.each(["removed", "stopped"])("retains the rollback hard-limit gap for a %s live workload", async state => {
    const { telemetry } = admissionService([report(nodeA, 24, 1)], [appEvidence("existing-app", 1, 4, 1)]);
    const previous = snapshot(4, "existing-app");
    const target = { ...previous, singleApps: state === "removed" ? [] : [{ ...previous.singleApps[0], runtimeState: "Stopped" }] };
    const result = await telemetry.evaluateAdmission({
      snapshot: target as never,
      rollbackSnapshot: previous as never,
      runningApps: [{ appId: "existing-app", serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation", hardLimitBytes: 4n * GiB, replicas: 1 }],
      inFlightSnapshots: [{ ...target, rollbackSnapshot: previous } as never],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(3n * GiB);
    expect(result.decision.inFlightPredictedBytes).toBe(3n * GiB);
  });

  it("falls back when the worker-published snapshot is stale", async () => {
    const { telemetry } = admissionService(
      [report(nodeA, 20, 5)],
      [],
      120_000,
    );
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot() as never,
      runningApps: [],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA],
    });
    expect(result).toEqual({
      usable: false,
      reason: "fresh worker-published Hybrid admission telemetry is unavailable",
    });
  });

  it("rejects when any schedulable node would cross its own safety reserve", async () => {
    const { telemetry } = admissionService([
      report(nodeA, 20, 5),
      report(nodeB, 5, 25),
    ]);
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot() as never,
      runningApps: [],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA, nodeB],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.decision.allowed).toBe(false);
    expect(result.decision.reason).toContain(nodeB);
  });

  it("scales historical predicted demand when replica count increases", async () => {
    const { telemetry } = admissionService(
      [report(nodeA, 16, 1)],
      [appEvidence("existing-app", 1, 2, 1)],
    );
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot(2, "existing-app", 10) as never,
      runningApps: [
        {
          appId: "existing-app",
          serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation",
          hardLimitBytes: 2n * GiB,
          replicas: 1,
        },
      ],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(9n * GiB);
    expect(result.decision.allowed).toBe(true);
  });

  it("does not correlation-discount replica growth that telemetry has not observed yet", async () => {
    const { telemetry } = admissionService(
      [report(nodeA, 16, 1)],
      [appEvidence("existing-app", 1, 12, 1)],
    );
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot(1, "new-app", 1) as never,
      runningApps: [
        {
          appId: "existing-app",
          serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation",
          hardLimitBytes: 12n * GiB,
          replicas: 6,
        },
      ],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.decision.predictedExistingGrowthBytes).toBe(11n * GiB);
  });

  it("reserves additional hard-limit RAM for the start-first replacement batch", async () => {
    const { telemetry } = admissionService(
      [report(nodeA, 24, 1)],
      [appEvidence("existing-app", 1, 2, 1)],
    );
    const candidate = snapshot(2, "existing-app");
    const result = await telemetry.evaluateAdmission({
      snapshot: {
        ...candidate,
        singleApps: candidate.singleApps.map(app => ({
          ...app, updatePolicy: { order: "start-first", parallelism: 1 },
        })),
      } as never,
      runningApps: [{ appId: "existing-app", serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation", hardLimitBytes: 2n * GiB, replicas: 1 }],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(2n * GiB);
  });

  it("does not reserve a replacement batch for a runtime start", async () => {
    const { telemetry } = admissionService(
      [report(nodeA, 24, 1)],
      [appEvidence("existing-app", 1, 2, 1)],
    );
    const candidate = snapshot(2, "existing-app");
    const result = await telemetry.evaluateAdmission({
      snapshot: {
        ...candidate,
        singleApps: candidate.singleApps.map(app => ({
          ...app, updatePolicy: { order: "start-first", parallelism: 1 },
        })),
      } as never,
      runtimeStart: true,
      runningApps: [{ appId: "existing-app", serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation", hardLimitBytes: 2n * GiB, replicas: 1 }],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(0n);
  });

  it("reserves newly enabled hard-limit growth when replica count is unchanged", async () => {
    const { telemetry } = admissionService(
      [report(nodeA, 16, 1)],
      [appEvidence("existing-app", 1, 2, 1)],
    );
    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot(4, "existing-app", 1) as never,
      runningApps: [
        {
          appId: "existing-app",
          serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation",
          hardLimitBytes: 2n * GiB,
          replicas: 1,
        },
      ],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA],
    });
    expect(result.usable).toBe(true);
    if (!result.usable) return;
    expect(result.requestedPredictedBytes).toBe(2n * GiB);
    expect(result.decision.allowed).toBe(true);
  });
});

describe("worker collection completeness", () => {
  const config = {
    get: (key: string, fallback?: unknown) =>
      key === "WORKER_ID" ? "worker-1" : fallback,
  };

  it("rejects a complete census that expires during collection", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    policy.set({ maxTelemetryAgeSeconds: 30 });
    const prisma = {
      singleApp: { findMany: vi.fn().mockResolvedValue([{ id: "existing-app", actualReplicas: 1 }]) },
      remoteLocation: { findMany: vi.fn().mockResolvedValue([{ swarmNodeId: nodeA }]) },
    };
    vi.useFakeTimers();
    try {
      const nodeProbe = {
        collect: vi.fn(async () => {
          await vi.advanceTimersByTimeAsync(30_001);
          return [report(nodeA, 20, 1)];
        }),
      };
      const telemetry = new CapacityTelemetryService(store as never, policy, prisma as never, nodeProbe as never);
      await expect(telemetry.observeNow()).rejects.toThrow("expired during collection");
      expect(store.points).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not append partial app telemetry when a schedulable node is missing", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    const prisma = {
      singleApp: {
        findMany: vi.fn(() =>
          Promise.resolve([{ id: "existing-app", actualReplicas: 1 }]),
        ),
      },
      remoteLocation: {
        findMany: vi.fn(() =>
          Promise.resolve([
            { swarmNodeId: nodeA },
            { swarmNodeId: nodeB },
          ]),
        ),
      },
      workerReconciliationState: {
        findFirst: vi.fn(() => Promise.resolve(null)),
      },
    };
    const nodeProbe = {
      collect: vi.fn(() => Promise.resolve([report(nodeA, 20, 5)])),
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      nodeProbe as never,
    );

    await expect(telemetry.observeNow()).rejects.toThrow(
      /does not cover every schedulable node/,
    );
    expect(store.points).toEqual([]);
  });

  it("includes replicas on a paused node in application aggregation while excluding it from headroom", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    const prisma = {
      singleApp: {
        findMany: vi.fn(() =>
          Promise.resolve([{ id: "existing-app", actualReplicas: 2 }]),
        ),
      },
      remoteLocation: {
        findMany: vi.fn(() => Promise.resolve([{ swarmNodeId: nodeA }])),
      },
      workerReconciliationState: {
        findFirst: vi.fn(() => Promise.resolve(null)),
      },
    };
    const nodeProbe = {
      collect: vi.fn(() =>
        Promise.resolve([
          report(nodeA, 20, 1),
          report(nodeB, 18, 1),
        ]),
      ),
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      nodeProbe as never,
    );

    const { points } = await telemetry.observeNow();
    const appPoint = points.find((point) => point.appId === "existing-app");
    expect(appPoint?.memoryCurrentBytes).toBe(2n * GiB);
    expect(appPoint?.replicaCount).toBe(2);
    expect(appPoint?.containerId.split(",")).toHaveLength(2);
    expect(points.filter((point) => point.appId === undefined)).toHaveLength(1);
    expect(
      points.find(
        (point) => point.appId === undefined && point.nodeId === nodeB,
      ),
    ).toBeUndefined();
  });

  it("zeroes drifting app memory but preserves its point and node-level evidence", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    const prisma = {
      singleApp: {
        findMany: vi.fn(() =>
          Promise.resolve([{ id: "existing-app", actualReplicas: 2 }]),
        ),
      },
      remoteLocation: {
        findMany: vi.fn(() => Promise.resolve([{ swarmNodeId: nodeA }])),
      },
      workerReconciliationState: {
        findFirst: vi.fn(() => Promise.resolve(null)),
      },
    };
    const nodeProbe = {
      collect: vi.fn(() => Promise.resolve([report(nodeA, 20, 1)])),
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      nodeProbe as never,
    );

    const { points, replicaCoverage } = await telemetry.observeNow();
    expect(replicaCoverage).toEqual({
      missingReplicaCount: 1,
      unexpectedReplicaCount: 0,
      unknownAppCount: 0,
      driftingAppIds: ["existing-app"],
      observedReplicaCounts: { "existing-app": 1 },
    });
    expect(points.find((point) => point.appId === "existing-app")).toMatchObject({
      memoryCurrentBytes: 0n,
      memoryPeakBytes: 0n,
    });
    expect(points.filter((point) => point.appId === undefined)).toHaveLength(1);
    expect(points.find((point) => point.nodeId === nodeA)).toBeDefined();
  });

  it("retains a drifting app's fresh OOM counter in app history", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    const prisma = {
      singleApp: {
        findMany: vi.fn(() => Promise.resolve([{ id: "existing-app", actualReplicas: 2 }])),
      },
      remoteLocation: {
        findMany: vi.fn(() => Promise.resolve([{ swarmNodeId: nodeA }])),
      },
      workerReconciliationState: {
        findFirst: vi.fn(() => Promise.resolve(null)),
      },
    };
    const probe = report(nodeA, 20, 1);
    const nodeProbe = {
      collect: vi.fn(() => Promise.resolve([{
        ...probe,
        containers: [{ ...probe.containers[0], oomEvents: "2" }],
      }])),
    };
    const telemetry = new CapacityTelemetryService(
      store as never, policy, prisma as never, nodeProbe as never,
    );
    const { points } = await telemetry.observeNow();
    expect(points.find((point) => point.appId === "existing-app")).toMatchObject({
      memoryCurrentBytes: 0n,
      memoryPeakBytes: 0n,
      oomEvents: 2n,
    });
  });

  it("zeroes unknown app memory but preserves its point and node-level evidence", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    const prisma = {
      singleApp: {
        findMany: vi.fn(() => Promise.resolve([])),
      },
      remoteLocation: {
        findMany: vi.fn(() => Promise.resolve([{ swarmNodeId: nodeA }])),
      },
      workerReconciliationState: {
        findFirst: vi.fn(() => Promise.resolve(null)),
      },
    };
    const nodeProbe = {
      collect: vi.fn(() => Promise.resolve([report(nodeA, 20, 1)])),
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      nodeProbe as never,
    );

    const { points, replicaCoverage } = await telemetry.observeNow();
    expect(replicaCoverage.unknownAppCount).toBe(1);
    expect(points.find((point) => point.appId === "existing-app")).toMatchObject({
      memoryCurrentBytes: 0n,
      memoryPeakBytes: 0n,
    });
    expect(points.filter((point) => point.appId === undefined)).toHaveLength(1);
  });

  it("fails closed when an unknown app container reports OOM", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    const prisma = {
      singleApp: { findMany: vi.fn(() => Promise.resolve([])) },
      remoteLocation: { findMany: vi.fn(() => Promise.resolve([{ swarmNodeId: nodeA }])) },
      workerReconciliationState: { findFirst: vi.fn(() => Promise.resolve(null)) },
    };
    const census = report(nodeA, 20, 1);
    census.containers[0].appId = "orphan-app";
    census.containers[0].oomEvents = "1";
    const nodeProbe = { collect: vi.fn(() => Promise.resolve([census])) };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      nodeProbe as never,
    );

    await expect(telemetry.observeNow()).rejects.toThrow(
      "unknown application containers report OOM events",
    );
  });

  it("persists replica coverage and legacy-label reason code without failing collection", async () => {
    const upsert = vi.fn((query: { create?: { lastResult?: unknown; successCount?: number }; update?: { lastResult?: unknown } }) =>
      Promise.resolve(query.create ?? query.update));
    const prisma = {
      singleApp: { findMany: vi.fn().mockResolvedValue([{ id: "existing-app", name: "Existing", memoryBytes: 2n * GiB, actualReplicas: 2, desiredReplicas: 2, appGroupId: "group-deployed" }]) },
      remoteLocation: { findMany: vi.fn().mockResolvedValue([{ swarmNodeId: nodeA }]) },
      appGroupDeployment: { findMany: vi.fn().mockResolvedValue([]) },
      workerReconciliationState: { findFirst: vi.fn().mockResolvedValue(null), upsert },
    };
    const nodeProbe = { collect: vi.fn().mockResolvedValue([report(nodeA, 20, 1)]) };
    const telemetry = new CapacityTelemetryService(
      new MemoryStore() as never,
      new CapacityPolicyService(config as never),
      prisma as never,
      nodeProbe as never,
    );
    const reconciler = new CapacityTelemetryReconcilerService(telemetry, config as never);
    await reconciler.collect(true);
    expect(upsert).toHaveBeenCalledTimes(1);
    const created = upsert.mock.calls[0]?.[0].create;
    expect(created).toMatchObject({
      lastResult: {
        admissionMode: "Hybrid",
        reasonCode: "IncompleteReplicaCoverageCheckLegacyLabels",
        replicaCoverage: {
          missingReplicaCount: 1,
          unexpectedReplicaCount: 0,
          unknownAppCount: 0,
        },
        admissionEvidence: {
          apps: [{
            appId: "existing-app",
            confidence: 0,
            recentOomEvents: "0",
            predictedBytes: (4n * GiB).toString(),
          }],
        },
      },
      successCount: 1,
    });
  });

  it("collects drift-tolerant telemetry in a single pass without retrying or invalidating", async () => {
    const store = new MemoryStore();
    const upsert = vi.fn().mockResolvedValue({});
    const prisma = {
      singleApp: { findMany: vi.fn().mockResolvedValue([{ id: "existing-app", name: "Existing", memoryBytes: 2n * GiB, actualReplicas: 2, desiredReplicas: 2, appGroupId: "group-deployed" }]) },
      remoteLocation: { findMany: vi.fn().mockResolvedValue([{ swarmNodeId: nodeA }]) },
      appGroupDeployment: { findMany: vi.fn().mockResolvedValue([]) },
      workerReconciliationState: { findFirst: vi.fn().mockResolvedValue(null), upsert },
    };
    const nodeProbe = { collect: vi.fn()
      .mockResolvedValueOnce([report(nodeA, 20, 1)])
      .mockResolvedValueOnce([{
        ...report(nodeA, 20, 1),
        containers: [
          ...report(nodeA, 20, 1).containers,
          ...report(nodeB, 20, 1).containers.map(container => ({ ...container, id: "bbbbbbbbbbbb" })),
        ],
      }]) };
    const telemetry = new CapacityTelemetryService(
      store as never, new CapacityPolicyService(config as never),
      prisma as never, nodeProbe as never,
    );
    await new CapacityTelemetryReconcilerService(telemetry, config as never).collect(true);
    expect(nodeProbe.collect).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledOnce();
    expect(store.points.find(point => point.appId === "existing-app")).toMatchObject({
      memoryCurrentBytes: 0n,
      memoryPeakBytes: 0n,
    });
    expect(store.points.filter(point => point.appId === undefined)).toHaveLength(1);
  });

  it("invalidates fresh published evidence immediately when a whole node probe is missing", async () => {
    const store = new MemoryStore();
    const policy = new CapacityPolicyService(config as never);
    let lastResult: Record<string, unknown> = {
      admissionEvidence: publishedEvidence(
        [report(nodeA, 20, 5), report(nodeB, 18, 6)],
        [appEvidence("existing-app", 2, 4, 2)],
      ),
    };
    const lastSuccessAt = new Date();
    const upsert = vi.fn((query: { update?: { lastResult?: unknown }; create?: { lastResult?: unknown } }) => {
      const result = query.update?.lastResult ?? query.create?.lastResult;
      if (result && typeof result === "object") {
        lastResult = result as Record<string, unknown>;
      }
      return Promise.resolve({});
    });
    const prisma = {
      singleApp: {
        findMany: vi.fn(() =>
          Promise.resolve([{ id: "existing-app", actualReplicas: 1 }]),
        ),
      },
      remoteLocation: {
        findMany: vi.fn(() =>
          Promise.resolve([
            { swarmNodeId: nodeA },
            { swarmNodeId: nodeB },
          ]),
        ),
      },
      workerReconciliationState: {
        findFirst: vi.fn((query: { where?: { key?: string } }) =>
          Promise.resolve(
            query.where?.key === "capacityTelemetry"
              ? { lastResult, lastSuccessAt }
              : null,
          ),
        ),
        upsert,
      },
    };
    const nodeProbe = {
      collect: vi.fn(() => Promise.resolve([report(nodeA, 20, 5)])),
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      nodeProbe as never,
    );
    const reconciler = new CapacityTelemetryReconcilerService(
      telemetry,
      config as never,
    );

    await reconciler.collect(true);

    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert.mock.calls[0]?.[0].create).toMatchObject({ failureCount: 1, lastResult: { unavailable: true, admissionEvidence: null } });
    expect(lastResult).toMatchObject({
      unavailable: true,
      admissionEvidence: null,
    });

    const result = await telemetry.evaluateAdmission({
      snapshot: snapshot() as never,
      runningApps: [
        {
          appId: "existing-app",
          serviceName: "existing-app", reverseStopFirst: true, generation: "test-generation",
          hardLimitBytes: 4n * GiB,
          replicas: 2,
        },
      ],
      inFlightSnapshots: [],
      schedulableNodeIds: [nodeA, nodeB],
    });
    expect(result).toEqual({
      usable: false,
      reason: "fresh worker-published Hybrid admission telemetry is unavailable",
    });
  });
});

describe("capacity policy validation", () => {
  const config = {
    get: (_key: string, fallback?: unknown) => fallback,
  };

  it("rejects fractional application and node percentage settings before persistence", () => {
    const policy = new CapacityPolicyService(config as never);
    expect(() =>
      policy.set({ applicationMarginPercent: 15.5 }),
    ).toThrow(/application margin must be an integer/);
    expect(() =>
      policy.set({ nodeSafetyBufferPercent: 20.5 }),
    ).toThrow(/node safety buffer must be an integer/);
  });
});

describe("worker admission evidence publication", () => {
  it.each([[false, false], [true, false], [false, true], [true, true]])("publishes deployed limits only after generation completion (pre-success=%s, rolled-back=%s)", async (preSuccess, rolledBack) => {
    const store = new MemoryStore();
    const now = new Date().toISOString();
    store.points.push(
      {
        observedAt: now,
        nodeId: nodeA,
        appId: "existing-app",
        replicaCount: 1,
        containerId: "aaaaaaaaaaaa",
        containerStartedAt: new Date(Date.now() - 60_000).toISOString(),
        memoryCurrentBytes: 1n * GiB,
        memoryPeakBytes: 1n * GiB,
        oomEvents: 0n,
        nodeMemoryAvailableBytes: 20n * GiB,
        nodeMemoryTotalBytes: 32n * GiB,
        bucketSeconds: 30,
      },
      {
        observedAt: now,
        nodeId: nodeA,
        memoryCurrentBytes: 1n * GiB,
        memoryPeakBytes: 1n * GiB,
        startupPeakBytes: 3n * GiB,
        oomEvents: 0n,
        nodeMemoryAvailableBytes: 20n * GiB,
        nodeMemoryTotalBytes: 32n * GiB,
        bucketSeconds: 30,
      },
    );
    const config = {
      get: (_key: string, fallback?: unknown) => fallback,
    };
    const policy = new CapacityPolicyService(config as never);
    const upsert = vi.fn(() => Promise.resolve({}));
    const prisma = {
      singleApp: {
        findMany: () =>
          Promise.resolve([
            {
              id: "existing-app",
              name: "Existing",
              memoryBytes: 1n * GiB,
              appGroupId: "group-deployed",
              actualReplicas: 1,
              desiredReplicas: 1,
            },
          ]),
      },
      appGroupDeployment: {
        findMany: (query: { where: { status: { in: string[] } } }) => Promise.resolve(query.where.status.in.includes("Succeeded") ? [...(rolledBack ? [{
          appGroupId: "group-deployed", version: 2, status: "RolledBack", rollbackTargetVersion: 1,
          completedAt: new Date(Date.parse(now) + (preSuccess ? 1000 : -30_000)),
          stackConfig: JSON.stringify({ appGroup: { id: "group-deployed" }, singleApps: [{ id: "existing-app", resources: { memoryBytes: (8n * GiB).toString() } }] }),
        }] : []), {
          appGroupId: "group-deployed",
          version: 1, status: "Succeeded",
          completedAt: new Date(Date.parse(now) + (!rolledBack && preSuccess ? 1000 : -60_000)),
          stackConfig: JSON.stringify({ appGroup: { id: "group-deployed" }, singleApps: [{ id: "existing-app", resources: { memoryBytes: (2n * GiB).toString() } }] }),
        }] : []),
      },
      workerReconciliationState: {
        upsert,
        updateMany: () => Promise.resolve({ count: 0 }),
      },
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      { collect: vi.fn() } as never,
    );
    const diagnostics = await telemetry.publishDiagnostics("worker-1");
    expect(diagnostics.nodes).toEqual([
      expect.objectContaining({
        nodeId: nodeA,
        startupPeakBytes: (3n * GiB).toString(),
      }),
    ]);
    expect(diagnostics.admissionEvidence).toMatchObject({
      nodes: [
        {
          nodeId: nodeA,
          memoryAvailableBytes: (20n * GiB).toString(),
          memoryTotalBytes: (32n * GiB).toString(),
        },
      ],
      apps: preSuccess ? [] : [
        {
          appId: "existing-app",
          replicas: 1,
          generation: `group-deployed:${rolledBack ? 2 : 1}:${new Date(Date.parse(now) - (rolledBack ? 30_000 : 60_000)).toISOString()}`,
          hardLimitBytes: (2n * GiB).toString(),
        },
      ],
    });
    expect(upsert).toHaveBeenCalledOnce();
  });

  it("publishes the replica count validated with the memory sample even if the database advances before publication", async () => {
    const completedAt = new Date(Date.now() - 60_000);
    const store = new MemoryStore();
    const config = {
      get: (_key: string, fallback?: unknown) => fallback,
    };
    const policy = new CapacityPolicyService(config as never);
    const singleAppFindMany = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "existing-app",
          name: "Existing",
          appGroupId: "group-deployed",
          memoryBytes: 2n * GiB,
          actualReplicas: 1,
          desiredReplicas: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "existing-app",
          name: "Existing",
          appGroupId: "group-deployed",
          memoryBytes: 2n * GiB,
          actualReplicas: 6,
          desiredReplicas: 6,
        },
      ]);
    const upsert = vi.fn(() => Promise.resolve({}));
    const prisma = {
      singleApp: { findMany: singleAppFindMany },
      remoteLocation: {
        findMany: () => Promise.resolve([{ swarmNodeId: nodeA }]),
      },
      appGroupDeployment: {
        findMany: (query: { where: { status: { in: string[] } } }) => Promise.resolve(query.where.status.in.includes("Succeeded") ? [{
          appGroupId: "group-deployed", version: 1, status: "Succeeded", completedAt,
          stackConfig: JSON.stringify({ appGroup: { id: "group-deployed" }, singleApps: [{ id: "existing-app", resources: { memoryBytes: (2n * GiB).toString() } }] }),
        }] : []),
      },
      workerReconciliationState: {
        upsert,
        updateMany: () => Promise.resolve({ count: 0 }),
      },
    };
    const telemetry = new CapacityTelemetryService(
      store as never,
      policy,
      prisma as never,
      {
        collect: vi.fn(() => Promise.resolve([report(nodeA, 20, 1)])),
      } as never,
    );

    const { points } = await telemetry.observeNow();
    expect(
      points.find((point) => point.appId === "existing-app")?.replicaCount,
    ).toBe(1);

    const diagnostics = await telemetry.publishDiagnostics("worker-1");
    expect(diagnostics.admissionEvidence.apps).toEqual([
      expect.objectContaining({
        appId: "existing-app",
        replicas: 1,
        hardLimitBytes: (2n * GiB).toString(),
      }),
    ]);
    expect(singleAppFindMany).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledOnce();
  });

  it("publishes hard-limit prediction while preserving OOM evidence for a drifting app", async () => {
    const store = new MemoryStore();
    const completedAt = new Date(Date.now() - 60_000);
    const config = { get: (_key: string, fallback?: unknown) => fallback };
    const policy = new CapacityPolicyService(config as never);
    const observedAt = new Date(Date.now() - 30_000).toISOString();
    store.points.push(
      {
        observedAt,
        nodeId: nodeA,
        memoryCurrentBytes: 1n * GiB,
        memoryPeakBytes: 1n * GiB,
        oomEvents: 0n,
        memoryPsiSomeAvg10: 0,
        memoryPsiFullAvg10: 0,
        nodeMemoryAvailableBytes: 20n * GiB,
        nodeMemoryTotalBytes: 32n * GiB,
        bucketSeconds: 30,
      },
      {
        observedAt,
        nodeId: nodeA,
        appId: "existing-app",
        replicaCount: 1,
        containerId: "container-a",
        containerStartedAt: new Date(Date.now() - 86_400_000).toISOString(),
        memoryCurrentBytes: 1n * GiB,
        memoryPeakBytes: 2n * GiB,
        oomEvents: 3n,
        memoryPsiSomeAvg10: 0,
        memoryPsiFullAvg10: 0,
        nodeMemoryAvailableBytes: 20n * GiB,
        nodeMemoryTotalBytes: 32n * GiB,
        bucketSeconds: 30,
      },
    );
    const upsert = vi.fn(() => Promise.resolve({}));
    const prisma = {
      singleApp: {
        findMany: vi.fn().mockResolvedValue([{
          id: "existing-app", name: "Existing", appGroupId: "group-deployed",
          memoryBytes: 2n * GiB, actualReplicas: 1, desiredReplicas: 1,
        }]),
      },
      remoteLocation: { findMany: vi.fn().mockResolvedValue([{ swarmNodeId: nodeA }]) },
      appGroupDeployment: {
        findMany: vi.fn((query: { where: { status: { in: string[] } } }) => Promise.resolve(
          query.where.status.in.includes("Succeeded")
            ? [{ appGroupId: "group-deployed", version: 1, status: "Succeeded", completedAt,
                stackConfig: JSON.stringify({ appGroup: { id: "group-deployed" }, singleApps: [{ id: "existing-app", resources: { memoryBytes: (2n * GiB).toString() } }] }) }]
            : [],
        )),
      },
      workerReconciliationState: { upsert, updateMany: vi.fn(() => Promise.resolve({ count: 0 })) },
    };
    const telemetry = new CapacityTelemetryService(
      store as never, policy, prisma as never,
      { collect: vi.fn(() => Promise.resolve([])) } as never,
    );

    const diagnostics = await telemetry.publishDiagnostics("worker-1", {
      missingReplicaCount: 0,
      unexpectedReplicaCount: 0,
      unknownAppCount: 0,
      driftingAppIds: ["existing-app"],
      observedReplicaCounts: { "existing-app": 1 },
    });
    expect(diagnostics.admissionEvidence.apps).toMatchObject([{
      appId: "existing-app",
      replicas: 1,
      hardLimitBytes: (2n * GiB).toString(),
      predictedBytes: (2n * GiB).toString(),
      confidence: 0,
      recentOomEvents: "3",
    }]);
  });

  it("reserves the observed census count when it exceeds the database count (#543)", async () => {
    const store = new MemoryStore();
    const completedAt = new Date(Date.now() - 60_000);
    const config = { get: (_key: string, fallback?: unknown) => fallback };
    const policy = new CapacityPolicyService(config as never);
    const observedAt = new Date(Date.now() - 30_000).toISOString();
    store.points.push(
      {
        observedAt,
        nodeId: nodeA,
        memoryCurrentBytes: 1n * GiB,
        memoryPeakBytes: 1n * GiB,
        oomEvents: 0n,
        memoryPsiSomeAvg10: 0,
        memoryPsiFullAvg10: 0,
        nodeMemoryAvailableBytes: 20n * GiB,
        nodeMemoryTotalBytes: 32n * GiB,
        bucketSeconds: 30,
      },
      {
        observedAt,
        nodeId: nodeA,
        appId: "existing-app",
        replicaCount: 2,
        containerId: "container-a,container-b",
        containerStartedAt: new Date(Date.now() - 86_400_000).toISOString(),
        memoryCurrentBytes: 1n * GiB,
        memoryPeakBytes: 2n * GiB,
        oomEvents: 0n,
        memoryPsiSomeAvg10: 0,
        memoryPsiFullAvg10: 0,
        nodeMemoryAvailableBytes: 20n * GiB,
        nodeMemoryTotalBytes: 32n * GiB,
        bucketSeconds: 30,
      },
    );
    const upsert = vi.fn(() => Promise.resolve({}));
    const prisma = {
      singleApp: {
        findMany: vi.fn().mockResolvedValue([{
          id: "existing-app", name: "Existing", appGroupId: "group-deployed",
          memoryBytes: 4n * GiB, actualReplicas: 1, desiredReplicas: 1,
        }]),
      },
      remoteLocation: { findMany: vi.fn().mockResolvedValue([{ swarmNodeId: nodeA }]) },
      appGroupDeployment: {
        findMany: vi.fn((query: { where: { status: { in: string[] } } }) => Promise.resolve(
          query.where.status.in.includes("Succeeded")
            ? [{ appGroupId: "group-deployed", version: 1, status: "Succeeded", completedAt,
                stackConfig: JSON.stringify({ appGroup: { id: "group-deployed" }, singleApps: [{ id: "existing-app", resources: { memoryBytes: (4n * GiB).toString() } }] }) }]
            : [],
        )),
      },
      workerReconciliationState: { upsert, updateMany: vi.fn(() => Promise.resolve({ count: 0 })) },
    };
    const telemetry = new CapacityTelemetryService(
      store as never, policy, prisma as never,
      { collect: vi.fn(() => Promise.resolve([])) } as never,
    );

    const diagnostics = await telemetry.publishDiagnostics("worker-1", {
      missingReplicaCount: 0,
      unexpectedReplicaCount: 1,
      unknownAppCount: 0,
      driftingAppIds: ["existing-app"],
      observedReplicaCounts: { "existing-app": 2 },
    });
    expect(diagnostics.admissionEvidence.apps).toMatchObject([{
      appId: "existing-app",
      replicas: 2,
      hardLimitBytes: (8n * GiB).toString(),
      predictedBytes: (8n * GiB).toString(),
      confidence: 0,
      recentOomEvents: "0",
    }]);
  });

});
