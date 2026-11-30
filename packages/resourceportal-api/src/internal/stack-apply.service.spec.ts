import { ConfigService } from "@nestjs/config";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deploymentArtifactSha256 } from "./deployment-artifact";
import { StackRuntimeService } from "./stack-runtime.service";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { StackApplyService } from "./stack-apply.service";

type DockerChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  capturedInput: () => string;
};

function dockerProcess(stdout = "", exitCode = 0, stderr = "") {
  const chunks: Buffer[] = [];
  const child = new EventEmitter() as DockerChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  child.capturedInput = () => Buffer.concat(chunks).toString("utf8");
  child.stdin.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  queueMicrotask(() => {
    if (stdout) child.stdout.write(stdout);
    if (stderr) child.stderr.write(stderr);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", exitCode, null);
  });
  return child;
}
function hangingDockerProcess() {
  const chunks: Buffer[] = [];
  const child = new EventEmitter() as DockerChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  child.capturedInput = () => Buffer.concat(chunks).toString("utf8");
  child.stdin.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  return child;
}

function fixture(applyTimeoutMs?: number) {
  const runtime = {
    reconcileTenantNetwork: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
    reconcileAppGroupNetwork: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
    reconcileLegacyIngressNetwork: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
  };
  const config = {
    get: vi.fn((key: string, fallback?: unknown) =>
      key === "DOCKER_APPLY_TIMEOUT_MS" && applyTimeoutMs !== undefined
        ? applyTimeoutMs
        : fallback,
    ),
  };
  return {
    runtime,
    service: new StackApplyService(
      config as unknown as ConfigService,
      runtime as unknown as StackRuntimeService,
    ),
  };
}

const appGroupId = "11111111-1111-4111-8111-111111111111";
const appGroupNetwork = `rp-appgroup-${appGroupId}`;
const legacyIngressNetwork = `rp-ingress-${appGroupId}`;

function publicStack() {
  return `version: "3.9"\nservices:\n  web:\n    image: nginx:alpine\n    networks: [default]\n    deploy:\n      labels:\n        traefik.enable: "true"\n        traefik.swarm.network: ${appGroupNetwork}\nnetworks:\n  default:\n    external: true\n    name: ${appGroupNetwork}\n`;
}

function privateStack() {
  return `version: "3.9"\nservices:\n  worker:\n    image: busybox\n    networks: [default]\nnetworks:\n  default:\n    external: true\n    name: ${appGroupNetwork}\n`;
}

function advancedNetworkStack() {
  return `version: "3.9"\nservices:\n  worker:\n    image: busybox\n    networks: [default, rpnet_aaaaaaaa_aaaa_4aaa_8aaa_aaaaaaaaaaaa]\nnetworks:\n  default:\n    external: true\n    name: ${appGroupNetwork}\n  rpnet_aaaaaaaa_aaaa_4aaa_8aaa_aaaaaaaaaaaa:\n    external: true\n    name: rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\nx-resourceportal-networks:\n  - id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n    tenantId: bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb\n    cidr: 10.240.12.0/24\n    overlayCidr: 10.200.12.0/24\n    swarmNetworkName: rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n`;
}

function legacyPublicStack() {
  return `version: "3.9"\nservices:\n  web:\n    image: nginx:alpine\n    networks: [default, ingress]\n    deploy:\n      labels:\n        traefik.enable: "true"\n        traefik.swarm.network: ${legacyIngressNetwork}\nnetworks:\n  default:\n    name: ${appGroupNetwork}\n    driver: overlay\n  ingress:\n    external: true\n    name: ${legacyIngressNetwork}\n`;
}

describe("StackApplyService timeout boundary", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("terminates and settles a hung docker stack deploy", async () => {
    const child = hangingDockerProcess();
    spawnMock.mockReturnValueOnce(child);
    const { service } = fixture(50);
    const renderedStack = privateStack();

    const resultPromise = service.applyStack({
      stackName: "rp_test",
      // Skip asynchronous mkdtemp while the timeout test uses fake timers.
      dockerConfigPath: "/tmp/resourceportal-test-isolated-docker",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    await vi.advanceTimersByTimeAsync(50);
    const result = await resultPromise;

    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("timed out after 50ms");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });
});
describe("StackApplyService exact deployment artifact", () => {
  beforeEach(() => spawnMock.mockReset());

  it("passes the persisted v0.2 single-network artifact to docker stack deploy byte-for-byte", async () => {
    const renderedStack = publicStack();
    let child: DockerChild | undefined;
    spawnMock.mockImplementationOnce(() => {
      child = dockerProcess("stack updated");
      return child;
    });
    const { service } = fixture();

    const result = await service.applyStack({
      stackName: "rp_11111111_1111_4111_8111_111111111111",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result.exitCode).toBe(0);
    expect(child?.capturedInput()).toBe(renderedStack);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("prunes services omitted by both forward deployment and rollback", async () => {
    spawnMock.mockImplementation(() => dockerProcess("stack updated"));
    const { service } = fixture();

    // A rollback uses the same applyStack API with an older, smaller artifact.
    for (const renderedStack of [publicStack(), privateStack()]) {
      const result = await service.applyStack({
        stackName: "rp_11111111_1111_4111_8111_111111111111",
        renderedStack,
        artifactSha256: deploymentArtifactSha256(renderedStack),
        appGroupId,
      });
      expect(result.exitCode).toBe(0);
    }

    expect(spawnMock).toHaveBeenCalledTimes(2);
    for (const call of spawnMock.mock.calls) {
      const args = call[1] as string[];
      expect(args).toContain("--prune");
      expect(args).toContain("--with-registry-auth");
      expect(args.slice(-3)).toEqual(["-c", "-", "rp_11111111_1111_4111_8111_111111111111"]);
    }
  });

  it("prepares first-class tenant networks before deploying the stack", async () => {
    const renderedStack = advancedNetworkStack();
    spawnMock.mockImplementationOnce(() => dockerProcess("stack updated"));
    const { runtime, service } = fixture();

    const result = await service.applyStack({
      stackName: "rp_11111111_1111_4111_8111_111111111111",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result.exitCode).toBe(0);
    expect(runtime.reconcileTenantNetwork).toHaveBeenCalledWith({
      networkName: "rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      subnet: "10.200.12.0/24",
      networkId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      tenantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });
  });

  it("ensures the one App Group network and attaches Traefik before a public v0.2 deploy", async () => {
    const renderedStack = publicStack();
    spawnMock.mockImplementationOnce(() => dockerProcess("stack updated"));
    const { runtime, service } = fixture();

    const result = await service.applyStack({
      stackName: "rp_11111111_1111_4111_8111_111111111111",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result.exitCode).toBe(0);
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith({
      networkName: appGroupNetwork,
      traefikRequired: true,
    });
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenLastCalledWith({
      networkName: legacyIngressNetwork,
      required: false,
    });
  });

  it("keeps the App Group network for a private stack while detaching Traefik and cleaning legacy ingress", async () => {
    const renderedStack = privateStack();
    spawnMock.mockImplementationOnce(() => dockerProcess("stack updated"));
    const { runtime, service } = fixture();

    const result = await service.applyStack({
      stackName: "rp_11111111_1111_4111_8111_111111111111",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result.exitCode).toBe(0);
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith({
      networkName: appGroupNetwork,
      traefikRequired: false,
    });
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenCalledWith({
      networkName: legacyIngressNetwork,
      required: false,
    });
  });

  it("replays a historical v0.1.x artifact on its legacy ingress network without rewriting it", async () => {
    const renderedStack = legacyPublicStack();
    let child: DockerChild | undefined;
    spawnMock.mockImplementationOnce(() => {
      child = dockerProcess("legacy stack updated");
      return child;
    });
    const { runtime, service } = fixture();

    const result = await service.applyStack({
      stackName: "rp_11111111_1111_4111_8111_111111111111",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result.exitCode).toBe(0);
    expect(child?.capturedInput()).toBe(renderedStack);
    expect(runtime.reconcileAppGroupNetwork).not.toHaveBeenCalled();
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenCalledTimes(1);
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenCalledWith({
      networkName: legacyIngressNetwork,
      required: true,
    });
  });

  it("fails before every side effect when the bytes do not match the persisted digest", async () => {
    const renderedStack = publicStack();
    const { runtime, service } = fixture();

    const result = await service.applyStack({
      stackName: "rp_stack",
      renderedStack: `${renderedStack}\n# mutated after persistence\n`,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result).toMatchObject({
      exitCode: 2,
      command: "verify deployment artifact sha256",
    });
    expect(runtime.reconcileAppGroupNetwork).not.toHaveBeenCalled();
    expect(runtime.reconcileLegacyIngressNetwork).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not deploy when App Group network preparation fails", async () => {
    const renderedStack = publicStack();
    const { runtime, service } = fixture();
    runtime.reconcileAppGroupNetwork.mockResolvedValueOnce({
      success: false,
      changed: false,
      error: "Error response from daemon: network rp-appgroup-test not found",
    });

    const result = await service.applyStack({
      stackName: "rp_stack",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("network rp-appgroup-test not found");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("StackApplyService does not inherit worker Docker credentials (#218)", () => {
  it("uses a private disposable config even for a public-image deployment", async () => {
    const { stat } = await import("node:fs/promises");
    spawnMock.mockReset();
    spawnMock.mockImplementationOnce(() => dockerProcess("stack updated"));
    const { service } = fixture();
    const renderedStack = privateStack();
    const result = await service.applyStack({
      stackName: "rp_isolated",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
    });
    expect(result.exitCode).toBe(0);
    const opts = spawnMock.mock.calls[0]?.[2] as { env: { DOCKER_CONFIG: string } };
    expect(opts.env.DOCKER_CONFIG).toMatch(/resourceportal-docker-deploy-/);
    await expect(stat(opts.env.DOCKER_CONFIG)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("forwards explicit scoped credential store instead of the inherited Docker config", async () => {
    spawnMock.mockReset();
    spawnMock.mockImplementationOnce(() => dockerProcess("stack updated"));
    const { service } = fixture();
    const renderedStack = privateStack();
    await service.applyStack({
      stackName: "rp_isolated",
      renderedStack,
      artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId,
      dockerConfigPath: "/tmp/auth-for-one-deployment",
    });
    const opts = spawnMock.mock.calls[0]?.[2] as { env: { DOCKER_CONFIG: string } };
    expect(opts.env.DOCKER_CONFIG).toBe("/tmp/auth-for-one-deployment");
  });
});

describe("#539 runtime mutation fencing", () => {
  it("rechecks the lease immediately before spawning Docker, after network preparation", async () => {
    spawnMock.mockReset();
    const { service, runtime } = fixture();
    const renderedStack = privateStack();
    const beforeMutation = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lease lost"));
    await expect(service.applyStack({
      stackName: "rp_test", renderedStack, artifactSha256: deploymentArtifactSha256(renderedStack),
      appGroupId, dockerConfigPath: "/tmp/fixture-docker-config", beforeMutation,
    })).rejects.toThrow("lease lost");
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledOnce();
    expect(runtime.reconcileAppGroupNetwork.mock.calls[0]?.[1]).toBe(beforeMutation);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
