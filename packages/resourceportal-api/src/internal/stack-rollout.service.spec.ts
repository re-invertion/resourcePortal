import { ConfigService } from "@nestjs/config";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { StackRolloutService } from "./stack-rollout.service";

type DockerChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
};

function hangingDockerProcess() {
  const child = new EventEmitter() as DockerChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

function dockerProcess(stdout: string) {
  const child = hangingDockerProcess();
  queueMicrotask(() => {
    child.stdout.write(stdout);
    child.stdout.end();
    child.stderr.end();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child;
}

describe("StackRolloutService docker command timeout", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("bounds a hung docker stack services inspection", async () => {
    const child = hangingDockerProcess();
    spawnMock.mockReturnValueOnce(child);
    const config = {
      get: vi.fn((key: string, fallback?: unknown) => {
        if (key === "DOCKER_RUNTIME_OPERATION_TIMEOUT_MS") return "50";
        if (key === "DOCKER_ROLLOUT_TIMEOUT_MS") return "500";
        return fallback;
      }),
    };
    const service = new StackRolloutService(config as unknown as ConfigService);

    const resultPromise = service.waitForRollout({
      stackName: "rp_test",
      expectedServices: [{ name: "rp_test_web", desiredReplicas: 1 }],
    });

    await vi.advanceTimersByTimeAsync(50);
    const result = await resultPromise;

    expect(result.success).toBe(false);
    expect(result.message).toBe("Docker stack services failed");
    expect(result.details).toContain("timed out after 50ms");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("honors a rollout deadline provided through string environment values", async () => {
    spawnMock.mockImplementation(() =>
      dockerProcess('{"Name":"rp_test_web","Replicas":"0/1"}\n'),
    );
    const config = {
      get: vi.fn((key: string, fallback?: unknown) => {
        if (key === "DOCKER_RUNTIME_OPERATION_TIMEOUT_MS") return "100";
        if (key === "DOCKER_ROLLOUT_TIMEOUT_MS") return "50";
        if (key === "DOCKER_ROLLOUT_POLL_INTERVAL_MS") return "10";
        return fallback;
      }),
    };
    const service = new StackRolloutService(config as unknown as ConfigService);

    const resultPromise = service.waitForRollout({
      stackName: "rp_test",
      expectedServices: [{ name: "rp_test_web", desiredReplicas: 1 }],
    });

    await vi.advanceTimersByTimeAsync(70);
    const result = await resultPromise;

    expect(result.success).toBe(false);
    expect(result.message).toBe("Rollout timed out");
    expect(spawnMock.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("StackRolloutService strict service convergence", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const config = {
    get: (_key: string, fallback?: unknown) =>
      _key === "DOCKER_ROLLOUT_TIMEOUT_MS" ? 20 :
      _key === "DOCKER_ROLLOUT_POLL_INTERVAL_MS" ? 5 : fallback,
  };

  it.each([
    ["missing service", "", "missing"],
    ["unexpected service", '{"Name":"rp_test_web","Replicas":"1/1"}\n{"Name":"rp_test_orphan","Replicas":"1/1"}\n', "unexpected service"],
    ["malformed replicas", '{"Name":"rp_test_web","Replicas":"garbage"}\n', "invalid replicas"],
    ["missing one expected service", '{"Name":"rp_test_web","Replicas":"1/1"}\n', "rp_test_api: missing"],
  ])("rejects %s", async (_caseName, dockerOutput, expectedText) => {
    spawnMock.mockImplementation(() => dockerProcess(dockerOutput));
    const service = new StackRolloutService(config as unknown as ConfigService);
    const expectedServices = [
      { name: "rp_test_web", desiredReplicas: 1 },
      ...(_caseName === "missing one expected service" ? [{ name: "rp_test_api", desiredReplicas: 1 }] : []),
    ];
    const resultPromise = service.waitForRollout({ stackName: "rp_test", expectedServices });
    await vi.advanceTimersByTimeAsync(60);
    const result = await resultPromise;
    expect(result.success).toBe(false);
    expect(result.details).toContain(expectedText);
  });
});

describe("StackRolloutService healthcheck stability gate", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("requires three consecutive matching polls when explicitly requested", async () => {
    spawnMock.mockImplementation((_command: string, args: string[]) =>
      dockerProcess(args.includes("ls") ? "abcdefghijklmnopqrstuvwxy|Ready" :
        args.includes("ps") ? "rp_test_web.1|Running|Running 1 second ago" :
        '{"Name":"rp_test_web","Replicas":"1/1"}\n'),
    );
    const config = {
      get: (key: string, fallback?: unknown) =>
        key === "DOCKER_ROLLOUT_TIMEOUT_MS" ? 100 :
        key === "DOCKER_ROLLOUT_POLL_INTERVAL_MS" ? 5 : fallback,
    };
    const service = new StackRolloutService(config as unknown as ConfigService);
    const resultPromise = service.waitForRollout({
      stackName: "rp_test",
      expectedServices: [{ name: "rp_test_web", desiredReplicas: 1 }],
      readinessStabilityChecks: 3,
    });
    await vi.advanceTimersByTimeAsync(50);
    const result = await resultPromise;
    expect(result.success).toBe(true);
    expect(spawnMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe("StackRolloutService capacity task census", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["old renamed task", "abcdefghijklmnopqrstuvwxy|Ready", "rp_test_old.1|Shutdown|Running 1 second ago", false],
    ["old same-name task", "abcdefghijklmnopqrstuvwxy|Ready", "rp_test_web.1.old|Shutdown|Running 1 second ago", false],
    ["unreachable node", "abcdefghijklmnopqrstuvwxy|Down", "", false],
    ["finished old task", "abcdefghijklmnopqrstuvwxy|Ready", "rp_test_old.1|Shutdown|Shutdown 1 second ago", true],
  ])("holds capacity for %s until the actual census is safe", async (_scenario, nodes, oldTask, allowed) => {
    spawnMock.mockImplementation((_command: string, args: string[]) =>
      dockerProcess(args.includes("ls") ? String(nodes) :
        args.includes("ps") ? "rp_test_web.1|Running|Running 1 second ago\n" + String(oldTask) :
        '{"Name":"rp_test_web","Replicas":"1/1"}'),
    );
    const service = new StackRolloutService({
      get: (key: string) => key === "DOCKER_ROLLOUT_TIMEOUT_MS" ? 20 : key === "DOCKER_ROLLOUT_POLL_INTERVAL_MS" ? 5 : undefined,
    } as unknown as ConfigService);
    const promise = service.waitForRollout({ stackName: "rp_test", expectedServices: [{ name: "rp_test_web", desiredReplicas: 1 }] });
    await vi.advanceTimersByTimeAsync(60);
    expect((await promise).success).toBe(allowed);
  });
});

describe("StackRolloutService shared GPU census", () => {
  const nodeId = "abcdefghijklmnopqrstuvwxyz123456";
  const taskId = "task1234567890abcdefghijkl";
  const service = {
    ID: "service1234567890abcdefghij",
    Spec: {
      Name: "rp_test_web",
      Labels: { "com.docker.stack.namespace": "rp_test" },
      Mode: { Replicated: { Replicas: 1 } },
      TaskTemplate: {
        ContainerSpec: {
          Image: "alpine:3.20",
          Env: ["NVIDIA_VISIBLE_DEVICES=GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
        },
        Resources: { Limits: { NanoCPUs: 100000000, MemoryBytes: 67108864 } },
        Placement: { Constraints: [`node.id == ${nodeId}`] },
      },
    },
  };
  const expected = [{
    name: "rp_test_web",
    desiredReplicas: 1,
    image: "alpine:3.20",
    resources: {
      cpuNano: 100000000,
      memoryBytes: 67108864,
      gpuUuid: "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      gpuNodeId: nodeId,
    },
  }];

  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("accepts a shared GPU service without a whole-device reservation", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess(`${nodeId}|Ready\n`))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify(service)))
      .mockImplementationOnce(() => dockerProcess(`rp_test_web.1|Running|Running|alpine:3.20|${taskId}\n`))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify({
        ID: taskId,
        NodeID: nodeId,
        ServiceID: service.ID,
        DesiredState: "running",
        Status: { State: "running" },
        Spec: service.Spec.TaskTemplate,
      })))
      .mockImplementationOnce(() => dockerProcess(`${nodeId}|Ready\n`));
    const rollout = new StackRolloutService({ get: vi.fn() } as unknown as ConfigService);

    await expect(rollout.verifyStackTaskCensus(
      "rp_test", expected, Date.now() + 5000,
    )).resolves.toEqual({ success: true });
  });

  it("rejects a legacy whole-device reservation on a shared GPU service", async () => {
    const legacy = structuredClone(service);
    Object.assign(legacy.Spec.TaskTemplate.Resources, {
      Reservations: {
        GenericResources: [{
          DiscreteResourceSpec: { Kind: "NVIDIA-GPU", Value: 1 },
        }],
      },
    });
    spawnMock
      .mockImplementationOnce(() => dockerProcess(`${nodeId}|Ready\n`))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify(legacy)))
      .mockImplementationOnce(() => dockerProcess(`rp_test_web.1|Running|Running|alpine:3.20|${taskId}\n`))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify({
        ID: taskId,
        NodeID: nodeId,
        ServiceID: service.ID,
        DesiredState: "running",
        Status: { State: "running" },
        Spec: legacy.Spec.TaskTemplate,
      })))
      .mockImplementationOnce(() => dockerProcess(`${nodeId}|Ready\n`));
    const rollout = new StackRolloutService({ get: vi.fn() } as unknown as ConfigService);

    await expect(rollout.verifyStackTaskCensus(
      "rp_test", expected, Date.now() + 5000,
    )).resolves.toEqual({
      success: false,
      reason: "ServiceResourceMismatch:rp_test_web",
    });
  });

  it("accepts a legacy exclusive reservation when the artifact declares it", async () => {
    const legacy = structuredClone(service);
    Object.assign(legacy.Spec.TaskTemplate.Resources, {
      Reservations: {
        GenericResources: [{
          DiscreteResourceSpec: { Kind: "NVIDIA-GPU", Value: 1 },
        }],
      },
    });
    const legacyExpected = [{
      ...expected[0],
      resources: { ...expected[0].resources, gpuReservation: "exclusive" as const },
    }];
    spawnMock
      .mockImplementationOnce(() => dockerProcess(`${nodeId}|Ready\n`))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify(legacy)))
      .mockImplementationOnce(() => dockerProcess(`rp_test_web.1|Running|Running|alpine:3.20|${taskId}\n`))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify({
        ID: taskId,
        NodeID: nodeId,
        ServiceID: service.ID,
        DesiredState: "running",
        Status: { State: "running" },
        Spec: legacy.Spec.TaskTemplate,
      })))
      .mockImplementationOnce(() => dockerProcess(`${nodeId}|Ready\n`));
    const rollout = new StackRolloutService({ get: vi.fn() } as unknown as ConfigService);

    await expect(rollout.verifyStackTaskCensus(
      "rp_test", legacyExpected, Date.now() + 5000,
    )).resolves.toEqual({ success: true });
  });
});
