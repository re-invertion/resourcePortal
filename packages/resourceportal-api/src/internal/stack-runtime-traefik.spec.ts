import { ConfigService } from "@nestjs/config";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { StackRuntimeService } from "./stack-runtime.service";
import { renderTraefikLabels } from "./traefik-routing";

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
    if (stderr) child.stderr.write(stderr);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", exitCode, null);
  });
  return child;
}

function service() {
  const config = {
    get: vi.fn((key: string, fallback?: unknown) => {
      if (key === "TRAEFIK_SERVICE_NAME") {
        return "resourceportal-control-plane_traefik";
      }
      return fallback;
    }),
  };
  return new StackRuntimeService(config as unknown as ConfigService);
}

describe("StackRuntimeService v0.2 App Group networking", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("removes an App Group stack and its managed overlay networks", async () => {
    const appGroupId = "11111111-1111-4111-8111-111111111111";
    const appNetwork = `rp-appgroup-${appGroupId}`;
    const legacyNetwork = `rp-ingress-${appGroupId}`;
    spawnMock
      .mockImplementationOnce(() => dockerProcess())
      .mockImplementationOnce(() => dockerProcess("app-network-id"))
      .mockImplementationOnce(() => dockerProcess("app-network-id"))
      .mockImplementationOnce(() => dockerProcess("app-network-id"))
      .mockImplementationOnce(() => dockerProcess())
      .mockImplementationOnce(() => dockerProcess())
      .mockImplementationOnce(() => dockerProcess("", 1, "No such network"));

    const result = await service().removeAppGroupRuntime(appGroupId);

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[0]?.[1]).toEqual([
      "stack",
      "rm",
      "rp_11111111_1111_4111_8111_111111111111",
    ]);
    expect(spawnMock.mock.calls[4]?.[1]).toEqual([
      "service",
      "update",
      "--network-rm",
      appNetwork,
      "resourceportal-control-plane_traefik",
    ]);
    expect(spawnMock.mock.calls[5]?.[1]).toEqual([
      "network",
      "rm",
      appNetwork,
    ]);
    expect(spawnMock.mock.calls[6]?.[1]).toEqual([
      "network",
      "inspect",
      legacyNetwork,
      "--format",
      "{{.Id}}",
    ]);
  });

  it("treats already-removed App Group runtime state as success", async () => {
    spawnMock
      .mockImplementationOnce(() =>
        dockerProcess("", 1, "Nothing found in stack: rp_missing"),
      )
      .mockImplementationOnce(() => dockerProcess("", 1, "No such network"))
      .mockImplementationOnce(() => dockerProcess("", 1, "No such network"));

    const result = await service().removeAppGroupRuntime(
      "11111111-1111-4111-8111-111111111111",
    );

    expect(result).toEqual({ success: true, changed: false });
  });


  it("creates an encrypted managed tenant overlay with the requested subnet", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("", 1, "No such network"))
      .mockImplementationOnce(() => dockerProcess("network-id"));

    const result = await service().reconcileTenantNetwork({
      networkName: "rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      subnet: "10.200.12.0/24",
      networkId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      tenantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[1]?.[1]).toEqual([
      "network",
      "create",
      "--driver",
      "overlay",
      "--attachable",
      "--opt",
      "encrypted",
      "--subnet",
      "10.200.12.0/24",
      "--label",
      "resourceportal.managed=true",
      "--label",
      "resourceportal.network.kind=tenant-network",
      "--label",
      "resourceportal.network.id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "--label",
      "resourceportal.tenant-id=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);
  });

  it("removes a managed tenant Network only after Docker reports it can be removed", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("rp-network-id"));

    const result = await service().removeTenantNetwork(
      "rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[1]?.[1]).toEqual([
      "network",
      "rm",
      "rp-network-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);
  });

  it("removes stale and publishes changed/missing Traefik labels in one update", async () => {
    spawnMock
      .mockImplementationOnce(() =>
        dockerProcess(
          JSON.stringify({
            "com.example.keep": "yes",
            "traefik.http.routers.old.rule": "Host(`old.example.com`)",
            "traefik.http.routers.web.rule": "Host(`old-web.example.com`)",
          }),
        ),
      )
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileTraefikLabels({
      serviceName: "rp_stack_web",
      desiredLabels: {
        "traefik.http.routers.web.rule": "Host(`app.example.com`)",
        "traefik.enable": "true",
      },
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      "docker",
      [
        "service",
        "update",
        "--label-rm",
        "traefik.http.routers.old.rule",
        "--label-add",
        "traefik.http.routers.web.rule=Host(`app.example.com`)",
        "--label-add",
        "traefik.enable=true",
        "rp_stack_web",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  });

  it("migrates legacy name-based router and service labels to immutable-ID labels", async () => {
    const appId = "11111111-1111-4111-8111-111111111111";
    const endpointId = "22222222-2222-4222-8222-222222222222";
    const objectName = `rp-${appId}-${endpointId}`;
    const desiredLabels = renderTraefikLabels({
      id: appId,
      name: "web",
      httpEndpoints: [{
        id: endpointId,
        name: "public",
        containerPort: 8080,
        protocolMode: "HTTPS",
        domains: [{ hostname: "app.example.com" }],
      }],
    });

    spawnMock
      .mockImplementationOnce(() =>
        dockerProcess(
          JSON.stringify({
            "traefik.enable": "true",
            "traefik.http.services.web-public.loadbalancer.server.port": "8080",
            "traefik.http.routers.web-public.rule":
              "Host(`old.example.com`)",
            "traefik.http.routers.web-public.service": "web-public",
            "traefik.http.routers.web-public.tls": "true",
          }),
        ),
      )
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileTraefikLabels({
      serviceName: "rp_stack_web",
      desiredLabels: desiredLabels ?? {},
    });

    expect(result).toEqual({ success: true, changed: true });
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    expect(args).toContain("traefik.http.services.web-public.loadbalancer.server.port");
    expect(args).toContain("traefik.http.routers.web-public.rule");
    expect(args).toContain("traefik.http.routers.web-public.service");
    expect(args).toContain("traefik.http.routers.web-public.tls");
    expect(args).toContain(
      `traefik.http.services.${objectName}.loadbalancer.server.port=8080`,
    );
    expect(args).toContain(
      `traefik.http.routers.${objectName}-https.rule=Host(\`app.example.com\`)`,
    );
  });

  it("is idempotent when current and desired Traefik labels match", async () => {
    spawnMock.mockImplementationOnce(() =>
      dockerProcess(
        JSON.stringify({
          "traefik.enable": "true",
          "traefik.http.routers.web.rule": "Host(`app.example.com`)",
        }),
      ),
    );

    const result = await service().reconcileTraefikLabels({
      serviceName: "rp_stack_web",
      desiredLabels: {
        "traefik.enable": "true",
        "traefik.http.routers.web.rule": "Host(`app.example.com`)",
      },
    });

    expect(result).toEqual({ success: true, changed: false });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("creates one managed App Group overlay and attaches Traefik for a public group", async () => {
    const networkName = "rp-appgroup-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("", 1, "No such network"))
      .mockImplementationOnce(() => dockerProcess("new-network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("base-network-id"))
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileAppGroupNetwork({
      networkName,
      traefikRequired: true,
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[1]?.[1]).toEqual([
      "network",
      "create",
      "--driver",
      "overlay",
      "--label",
      "resourceportal.managed=true",
      "--label",
      "resourceportal.network.kind=app-group",
      networkName,
    ]);
    expect(spawnMock.mock.calls[4]?.[1]).toEqual([
      "service",
      "update",
      "--network-add",
      networkName,
      "resourceportal-control-plane_traefik",
    ]);
  });

  it("creates a missing App Group overlay when Docker reports 'network <name> not found'", async () => {
    const networkName = "rp-appgroup-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() =>
        dockerProcess(
          "",
          1,
          `Error response from daemon: network ${networkName} not found`,
        ),
      )
      .mockImplementationOnce(() => dockerProcess("new-network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() =>
        dockerProcess(
          "",
          1,
          "no such service: resourceportal-control-plane_traefik",
        ),
      );

    const result = await service().reconcileAppGroupNetwork({
      networkName,
      traefikRequired: false,
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[1]?.[1]).toEqual([
      "network",
      "create",
      "--driver",
      "overlay",
      "--label",
      "resourceportal.managed=true",
      "--label",
      "resourceportal.network.kind=app-group",
      networkName,
    ]);
  });

  it("accepts a private App Group when the optional Traefik service is absent", async () => {
    const networkName = "rp-appgroup-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() =>
        dockerProcess(
          "",
          1,
          "no such service: resourceportal-control-plane_traefik",
        ),
      );

    const result = await service().reconcileAppGroupNetwork({
      networkName,
      traefikRequired: false,
    });

    expect(result).toEqual({ success: true, changed: false });
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it("still rejects a public App Group when the required Traefik service is absent", async () => {
    const networkName = "rp-appgroup-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() =>
        dockerProcess(
          "",
          1,
          "no such service: resourceportal-control-plane_traefik",
        ),
      );

    const result = await service().reconcileAppGroupNetwork({
      networkName,
      traefikRequired: true,
    });

    expect(result).toEqual({
      success: false,
      changed: false,
      error: "no such service: resourceportal-control-plane_traefik",
    });
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the App Group network but detaches Traefik when the group becomes private", async () => {
    const networkName = "rp-appgroup-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() =>
        dockerProcess("network-id\nbase-network-id"),
      )
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileAppGroupNetwork({
      networkName,
      traefikRequired: false,
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[3]?.[1]).toEqual([
      "service",
      "update",
      "--network-rm",
      networkName,
      "resourceportal-control-plane_traefik",
    ]);
    expect(
      spawnMock.mock.calls.some(
        (call) =>
          (call[1] as string[]).includes("rm") &&
          (call[1] as string[])[0] === "network",
      ),
    ).toBe(false);
  });

  it("detaches Traefik and removes only the obsolete legacy ingress overlay", async () => {
    const networkName = "rp-ingress-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() =>
        dockerProcess("network-id\nbase-network-id"),
      )
      .mockImplementationOnce(() => dockerProcess())
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileLegacyIngressNetwork({
      networkName,
      required: false,
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[3]?.[1]).toEqual([
      "service",
      "update",
      "--network-rm",
      networkName,
      "resourceportal-control-plane_traefik",
    ]);
    expect(spawnMock.mock.calls[4]?.[1]).toEqual([
      "network",
      "rm",
      networkName,
    ]);
  });

  it("can still recreate a legacy ingress overlay for exact v0.1.x artifact recovery", async () => {
    const networkName = "rp-ingress-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("", 1, "No such network"))
      .mockImplementationOnce(() => dockerProcess("new-network-id"))
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("base-network-id"))
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileLegacyIngressNetwork({
      networkName,
      required: true,
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[1]?.[1]).toContain(
      "resourceportal.network.kind=app-group-ingress-legacy",
    );
  });

  it("attaches a tenant service to the single App Group network", async () => {
    const networkName = "rp-appgroup-11111111-1111-4111-8111-111111111111";
    spawnMock
      .mockImplementationOnce(() => dockerProcess("network-id"))
      .mockImplementationOnce(() => dockerProcess("private-network-id"))
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().reconcileServiceNetwork({
      serviceName: "rp_stack_web",
      networkName,
      required: true,
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[2]?.[1]).toEqual([
      "service",
      "update",
      "--network-add",
      networkName,
      "rp_stack_web",
    ]);
  });

  it("detaches a pre-v0.2 tenant service from the shared control-plane ingress without deleting that network", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("shared-network-id"))
      .mockImplementationOnce(() =>
        dockerProcess("private-network-id\nshared-network-id"),
      )
      .mockImplementationOnce(() => dockerProcess());

    const result = await service().detachServiceFromPreV020SharedIngress({
      serviceName: "rp_stack_web",
    });

    expect(result).toEqual({ success: true, changed: true });
    expect(spawnMock.mock.calls[2]?.[1]).toEqual([
      "service",
      "update",
      "--network-rm",
      "resourceportal-control-plane_rp-ingress",
      "rp_stack_web",
    ]);
    expect(
      spawnMock.mock.calls.some(
        (call) =>
          (call[1] as string[])[0] === "network" &&
          (call[1] as string[])[1] === "rm",
      ),
    ).toBe(false);
  });

  it("leaves a pre-v0.2 service alone when it is already detached from shared ingress", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("shared-network-id"))
      .mockImplementationOnce(() => dockerProcess("private-network-id"));

    const result = await service().detachServiceFromPreV020SharedIngress({
      serviceName: "rp_stack_web",
    });

    expect(result).toEqual({ success: true, changed: false });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("refuses to mutate a network outside ResourcePortal tenant namespaces", async () => {
    await expect(
      service().reconcileAppGroupNetwork({
        networkName: "rp-control",
        traefikRequired: true,
      }),
    ).rejects.toThrow("Refusing unmanaged App Group network");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
