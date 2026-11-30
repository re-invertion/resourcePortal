import { ConfigService } from "@nestjs/config";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { StackRuntimeService } from "./stack-runtime.service";

function dockerProcess(stdout = "", exitCode = 0, stderr = "") {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (stdout) child.stdout.write(stdout);
    child.stdout.end();
    child.stderr.end(stderr);
    child.emit("close", exitCode, null);
  });
  return child;
}
function hangingDockerProcess() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

function service(runtimeTimeoutMs?: number) {
  return new StackRuntimeService({
    get: vi.fn((key: string, fallback?: unknown) =>
      key === "DOCKER_RUNTIME_OPERATION_TIMEOUT_MS" &&
      runtimeTimeoutMs !== undefined
        ? runtimeTimeoutMs
        : fallback,
    ),
  } as unknown as ConfigService);
}

describe("StackRuntimeService timeout boundary", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("settles a hung Docker runtime inspection at the configured timeout", async () => {
    const child = hangingDockerProcess();
    spawnMock.mockReturnValueOnce(child);

    const resultPromise = service(50).inspectStackServices("rp_stack");
    await vi.advanceTimersByTimeAsync(50);
    const result = await resultPromise;

    expect(result).toBeNull();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });
});
describe("StackRuntimeService observed service state", () => {
  beforeEach(() => spawnMock.mockReset());

  it("separates running replicas from Swarm desired replicas", async () => {
    spawnMock.mockImplementationOnce(() =>
      dockerProcess(
        JSON.stringify({
          Name: "rp_stack_web",
          Image: "nginx:1.29@sha256:abc",
          Replicas: "2/3",
        }),
      ),
    );

    await expect(service().inspectStackServices("rp_stack")).resolves.toEqual([
      {
        name: "rp_stack_web",
        image: "nginx:1.29@sha256:abc",
        runningReplicas: 2,
        desiredReplicas: 3,
      },
    ]);
  });

  it("returns unknown rather than inventing state for malformed Docker output", async () => {
    spawnMock.mockImplementationOnce(() =>
      dockerProcess(
        JSON.stringify({
          Name: "rp_stack_web",
          Image: "nginx",
          Replicas: "bad",
        }),
      ),
    );
    await expect(
      service().inspectStackServices("rp_stack"),
    ).resolves.toBeNull();
  });
});

describe("immutable service identity for inspection-only rollback", () => {
  beforeEach(() => spawnMock.mockReset());
  const digest = "nginx:1.29@sha256:" + "a".repeat(64);
  const summary = JSON.stringify({ Name: "rp_stack_web", Image: "nginx:1.29", Replicas: "1/1" });
  function spec(image: string, namespace = "rp_stack", replicas = 1) {
    return JSON.stringify({
      ID: "abcde12345abcde12345abcde",
      Spec: { Name: "rp_stack_web", Labels: { "com.docker.stack.namespace": namespace },
        Mode: { Replicated: { Replicas: replicas } }, TaskTemplate: { ContainerSpec: { Image: image } } },
    });
  }
  it("uses the full service spec digest rather than the truncated stack display", async () => {
    spawnMock.mockImplementationOnce(() => dockerProcess(summary))
      .mockImplementationOnce(() => dockerProcess(spec(digest)));
    await expect(service().inspectStackServices("rp_stack", { requireImmutableImage: true })).resolves.toEqual([
      { name: "rp_stack_web", image: digest, runningReplicas: 1, desiredReplicas: 1 },
    ]);
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    expect(args).toContain("inspect");
    expect(args).toContain("rp_stack_web");
  });
  it.each([
    spec("nginx:1.29"), spec(digest, "other_stack"), spec(digest, "rp_stack", 2),
    "malformed output",
  ])("rejects unverified service spec: %s", async (output) => {
    spawnMock.mockImplementationOnce(() => dockerProcess(summary))
      .mockImplementationOnce(() => dockerProcess(output));
    await expect(service().inspectStackServices("rp_stack", { requireImmutableImage: true })).resolves.toBeNull();
  });
});

describe("SEC-07 nested network mutation fencing", () => {
  beforeEach(() => spawnMock.mockReset());
  const missing = () => dockerProcess("", 1, "network not found");
  const existing = () => dockerProcess("fixture-network-id");
  const lost = () => Promise.reject(new Error("lease lost"));
  const appNetwork = "rp-appgroup-fixture";
  const legacyNetwork = "rp-ingress-fixture";
  it("denies tenant network creation after inspection", async () => {
    spawnMock.mockImplementationOnce(missing);
    await expect(service().reconcileTenantNetwork({
      networkName: "rp-tenant-fixture", subnet: "10.0.0.0/24", networkId: "fixture", tenantId: "fixture",
    }, lost)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
  it("denies AppGroup network creation after inspection", async () => {
    spawnMock.mockImplementationOnce(missing);
    await expect(service().reconcileAppGroupNetwork({ networkName: appNetwork, traefikRequired: true }, lost)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
  it("denies legacy network creation after inspection", async () => {
    spawnMock.mockImplementationOnce(missing);
    await expect(service().reconcileLegacyIngressNetwork({ networkName: legacyNetwork, required: true }, lost)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
  it("denies Traefik attachment after both network and service inspections", async () => {
    spawnMock.mockImplementationOnce(existing).mockImplementationOnce(existing)
      .mockImplementationOnce(() => dockerProcess("unrelated-network"));
    await expect(service().reconcileAppGroupNetwork({ networkName: appNetwork, traefikRequired: true }, lost)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });
  it("denies legacy Traefik detachment after inspection", async () => {
    spawnMock.mockImplementationOnce(existing).mockImplementationOnce(existing)
      .mockImplementationOnce(existing);
    await expect(service().reconcileLegacyIngressNetwork({ networkName: legacyNetwork, required: false }, lost)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });
  it("rechecks before removing a legacy network even after authorized detach", async () => {
    spawnMock.mockImplementationOnce(existing).mockImplementationOnce(existing)
      .mockImplementationOnce(existing).mockImplementationOnce(() => dockerProcess());
    const guard = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lease lost"));
    await expect(service().reconcileLegacyIngressNetwork({ networkName: legacyNetwork, required: false }, guard)).rejects.toThrow("lease lost");
    expect(guard).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });
});
describe("SEC-08 service absence evidence", () => {
  beforeEach(() => spawnMock.mockReset());
  it("requires successful namespace and complete service name lists", async () => {
    spawnMock.mockImplementationOnce(() => dockerProcess())
      .mockImplementationOnce(() => dockerProcess("unrelated_stack_api"));
    await expect(service().verifyStackServicesAbsent("rp_stack")).resolves.toBe(true);
  });
  it.each([
    ["service-id", "", 0], ["", "rp_stack_web", 0], ["", "", 1],
  ] as const)("fails closed with unexpected namespace or service list: %s %s %s", async (labelled, names, code) => {
    spawnMock.mockImplementationOnce(() => dockerProcess(labelled))
      .mockImplementationOnce(() => dockerProcess(names, code));
    await expect(service().verifyStackServicesAbsent("rp_stack")).resolves.toBe(false);
  });
});

describe("SEC-08 scoped cleanup and SEC-09 runtime fencing", () => {
  beforeEach(() => spawnMock.mockReset());
  const id = "abcde12345abcde12345abcde";
  const name = "rp_stack_web";
  const shortId = id.slice(0, 12);
  const inventory = shortId + "|" + name;
  const spec = JSON.stringify({ ID: id, Spec: { Name: name, Labels: { "com.docker.stack.namespace": "rp_stack" } } });
  it("rechecks authority after inspecting the exact service ID before cleanup", async () => {
    spawnMock.mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(spec))
      .mockImplementationOnce(() => dockerProcess(spec));
    const guard = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("lease lost"));
    await expect(service().removeOwnedOrphanServices("rp_stack", new Set([name]), guard)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(4);
    expect(guard).toHaveBeenCalledOnce();
  });
  it("F01 resolves the real Docker CLI abbreviated list ID and removes only the full ID", async () => {
    spawnMock.mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(spec))
      .mockImplementationOnce(() => dockerProcess(spec))
      .mockImplementationOnce(() => dockerProcess());
    const guard = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    await expect(service().removeOwnedOrphanServices("rp_stack", new Set([name]), guard)).resolves.toBe(true);
    expect(spawnMock.mock.calls.map(call => call[1] as unknown)).toEqual([
      ["service", "ls", "--format", "{{.ID}}|{{.Name}}"],
      ["service", "ls", "--filter", "label=com.docker.stack.namespace=rp_stack", "--format", "{{.ID}}|{{.Name}}"],
      ["service", "inspect", shortId, "--format", "{{json .}}"],
      ["service", "inspect", id, "--format", "{{json .}}"],
      ["service", "rm", id],
    ]);
    expect(guard).toHaveBeenCalledOnce();
  });
  it.each([
    [shortId + "|" + name, ""],
    [shortId + "|" + name, shortId + "|rp_stack_unknown"],
    [shortId + "|rp_stack_unknown", shortId + "|rp_stack_unknown"],
    [shortId + "|" + name, "zzzzzzzzzzzz|" + name],
    [inventory + "\n" + id + "|unrelated", inventory],
    [inventory + "\n" + inventory, inventory],
    ["bad|" + name, "bad|" + name],
  ])("F01 rejects incomplete or ambiguous inventory: %s / %s", async (all, labelled) => {
    spawnMock.mockImplementationOnce(() => dockerProcess(all))
      .mockImplementationOnce(() => dockerProcess(labelled));
    const guard = vi.fn<() => Promise<void>>();
    await expect(service().removeOwnedOrphanServices("rp_stack", new Set([name]), guard)).resolves.toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(guard).not.toHaveBeenCalled();
  });
  it.each([
    JSON.stringify({ ID: shortId, Spec: { Name: name, Labels: { "com.docker.stack.namespace": "rp_stack" } } }),
    JSON.stringify({ ID: "z".repeat(25), Spec: { Name: name, Labels: { "com.docker.stack.namespace": "rp_stack" } } }),
    JSON.stringify({ ID: id, Spec: { Name: "rp_stack_other", Labels: { "com.docker.stack.namespace": "rp_stack" } } }),
    JSON.stringify({ ID: id, Spec: { Name: name, Labels: { "com.docker.stack.namespace": "another_stack" } } }),
    "null",
    "not-json",
  ])("F01 refuses mismatched inspected identity: %s", async output => {
    spawnMock.mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(output));
    const guard = vi.fn<() => Promise<void>>();
    await expect(service().removeOwnedOrphanServices("rp_stack", new Set([name]), guard)).resolves.toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(guard).not.toHaveBeenCalled();
  });
  it("F01 rejects changed full identity on the second inspection", async () => {
    spawnMock.mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(inventory))
      .mockImplementationOnce(() => dockerProcess(spec))
      .mockImplementationOnce(() => dockerProcess(JSON.stringify({
        ID: shortId + "z".repeat(13), Spec: { Name: name, Labels: { "com.docker.stack.namespace": "rp_stack" } },
      })));
    const guard = vi.fn<() => Promise<void>>();
    await expect(service().removeOwnedOrphanServices("rp_stack", new Set([name]), guard)).resolves.toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(4);
    expect(guard).not.toHaveBeenCalled();
  });
  it("checks authority before every scale mutation, not just the first one", async () => {
    spawnMock.mockImplementationOnce(() => dockerProcess());
    const guard = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lease lost"));
    await expect(service().scaleServices([
      { stackName: "rp_stack", serviceName: "web", replicas: 0 },
      { stackName: "rp_stack", serviceName: "api", replicas: 0 },
    ], guard)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledTimes(2);
  });
});
