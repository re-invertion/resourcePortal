import { describe, expect, it, vi } from "vitest";
import { PrismaService } from "../prisma/prisma.service";
import { IngressReconcilerService } from "./ingress-reconciler.service";
import { StackRuntimeService } from "./stack-runtime.service";

type ReconcileInput = {
  serviceName: string;
  desiredLabels: Record<string, string>;
};

function singleNetworkArtifact(appGroupId: string) {
  const networkName = `rp-appgroup-${appGroupId}`;
  return `services:\n  web_app:\n    networks: [default]\n    deploy:\n      labels:\n        traefik.enable: "true"\n        traefik.swarm.network: ${networkName}\nnetworks:\n  default:\n    external: true\n    name: ${networkName}\n`;
}

function legacyArtifact(appGroupId: string) {
  const networkName = `rp-appgroup-${appGroupId}`;
  const legacy = `rp-ingress-${appGroupId}`;
  return `services:\n  web_app:\n    networks: [default, ingress]\n    deploy:\n      labels:\n        traefik.enable: "true"\n        traefik.swarm.network: ${legacy}\nnetworks:\n  default:\n    name: ${networkName}\n    driver: overlay\n  ingress:\n    external: true\n    name: ${legacy}\n`;
}

function preV020NetworklessArtifact() {
  return `services:\n  web_app:\n    image: nginx:alpine\n    deploy:\n      labels:\n        traefik.http.routers.web-app-public-https.rule: Host(\`app.example.com\`)\n`;
}

function deployedAppGroup(
  id = "11111111-1111-4111-8111-111111111111",
  topology: "single" | "legacy" | "pre-v020" = "single",
) {
  return {
    id,
    tenantId: "33333333-3333-4333-8333-333333333333",
    currentDeploymentVersion: 3,
    deployments: [
      {
        version: 3,
        renderedStack:
          topology === "single"
            ? singleNetworkArtifact(id)
            : topology === "legacy"
              ? legacyArtifact(id)
              : preV020NetworklessArtifact(),
      },
    ],
    singleApps: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        name: "web-app",
        pendingDeletion: false,
        httpEndpoints: [
          {
            id: "55555555-5555-4555-8555-555555555555",
            name: "public",
            containerPort: 8080,
            protocolMode: "HTTP_REDIRECT_TO_HTTPS",
            domains: [{ hostname: "app.example.com", type: "Managed", dnsStatus: "Valid", tenantId: "33333333-3333-4333-8333-333333333333" }],
          },
        ],
      },
    ],
  };
}

function serviceFor(appGroups: object[]) {
  const prisma = {
    appGroup: { findMany: vi.fn().mockResolvedValue(appGroups) },
  };
  const runtime = {
    reconcileAppGroupNetwork: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
    reconcileLegacyIngressNetwork: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
    reconcileServiceNetwork: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
    detachServiceFromPreV020SharedIngress: vi.fn().mockResolvedValue({
      success: true,
      changed: false,
    }),
    reconcileTraefikLabels: vi.fn((input: ReconcileInput) => {
      void input;
      return Promise.resolve({ changed: true, success: true });
    }),
  };
  return {
    runtime,
    service: new IngressReconcilerService(
      prisma as unknown as PrismaService,
      runtime as unknown as StackRuntimeService,
    ),
  };
}

describe("IngressReconcilerService v0.2 single App Group network", () => {
  it("can scope reconciliation to one App Group without changing the global default", async () => {
    const appGroup = deployedAppGroup();
    const prisma = {
      appGroup: { findMany: vi.fn().mockResolvedValue([appGroup]) },
    };
    const runtime = {
      reconcileAppGroupNetwork: vi.fn().mockResolvedValue({
        success: true,
        changed: false,
      }),
      reconcileLegacyIngressNetwork: vi.fn().mockResolvedValue({
        success: true,
        changed: false,
      }),
      reconcileServiceNetwork: vi.fn().mockResolvedValue({
        success: true,
        changed: false,
      }),
      detachServiceFromPreV020SharedIngress: vi.fn().mockResolvedValue({
        success: true,
        changed: false,
      }),
      reconcileTraefikLabels: vi.fn().mockResolvedValue({
        success: true,
        changed: false,
      }),
    };
    const service = new IngressReconcilerService(
      prisma as unknown as PrismaService,
      runtime as unknown as StackRuntimeService,
    );

    await service.reconcileBatch({ appGroupId: appGroup.id });

    expect(prisma.appGroup.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          currentDeploymentVersion: { not: null },
          id: appGroup.id,
        },
      }),
    );
  });

  it.each(["AppGroup", "SingleApp"] as const)(
    "does not restore public labels on stopped %s during periodic ingress reconciliation",
    async (stoppedKind) => {
      const group = deployedAppGroup();
      const stopped = stoppedKind === "AppGroup"
        ? { ...group, runtimeState: "Stopped" }
        : { ...group, runtimeState: "Running", singleApps: group.singleApps.map((app) => ({
            ...app,
            runtimeState: "Stopped",
          })) };
      const { runtime, service } = serviceFor([stopped]);

      await service.reconcileBatch();
      const networkName = `rp-appgroup-${group.id}`;
      expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith({
        networkName,
        traefikRequired: false,
      });
      expect(runtime.reconcileTraefikLabels).toHaveBeenCalledWith({
        serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
        desiredLabels: {},
      });
    },
  );

  it("keeps every tenant service on rp-appgroup and joins Traefik only for public groups", async () => {
    const appGroup = deployedAppGroup();
    const { runtime, service } = serviceFor([appGroup]);

    const result = await service.reconcileBatch();
    const networkName = `rp-appgroup-${appGroup.id}`;
    const legacyNetworkName = `rp-ingress-${appGroup.id}`;

    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith({
      networkName,
      traefikRequired: true,
    });
    expect(runtime.reconcileServiceNetwork).toHaveBeenNthCalledWith(1, {
      serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
      networkName,
      required: true,
    });
    expect(runtime.reconcileServiceNetwork).toHaveBeenNthCalledWith(2, {
      serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
      networkName: legacyNetworkName,
      required: false,
    });
    expect(runtime.reconcileTraefikLabels.mock.calls[0]?.[0]).toMatchObject({
      serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
      desiredLabels: {
        "traefik.swarm.network": networkName,
        "traefik.http.routers.rp-44444444-4444-4444-8444-444444444444-55555555-5555-4555-8555-555555555555-http.rule":
          "Host(`app.example.com`)",
      },
    });
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenLastCalledWith({
      networkName: legacyNetworkName,
      required: false,
    });
    expect(result).toEqual({ checked: 1, changed: 1, failed: 0 });
  });

  it("does not share Traefik object names for identical display names across App Groups", async () => {
    const first = deployedAppGroup("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const second = deployedAppGroup("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    second.singleApps[0] = {
      ...second.singleApps[0],
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      httpEndpoints: [{
        ...second.singleApps[0].httpEndpoints[0],
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      }],
    };
    const { runtime, service } = serviceFor([first, second]);

    await service.reconcileBatch();

    const [firstCall, secondCall] = runtime.reconcileTraefikLabels.mock.calls.map(
      (call) => call[0],
    );
    expect(firstCall.serviceName).not.toBe(secondCall.serviceName);
    const traefikKeys = (labels: Record<string, string>) =>
      Object.keys(labels).filter((key) => key.startsWith("traefik.http"));
    expect(
      traefikKeys(firstCall.desiredLabels).filter((key) =>
        traefikKeys(secondCall.desiredLabels).includes(key),
      ),
    ).toEqual([]);
  });

  it("keeps the shared App Group overlay for a private group but removes Traefik routing and legacy ingress", async () => {
    const appGroup = deployedAppGroup();
    appGroup.singleApps[0].httpEndpoints[0].domains = [];
    const { runtime, service } = serviceFor([appGroup]);

    await service.reconcileBatch();

    const networkName = `rp-appgroup-${appGroup.id}`;
    const legacyNetworkName = `rp-ingress-${appGroup.id}`;
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith({
      networkName,
      traefikRequired: false,
    });
    expect(runtime.reconcileServiceNetwork).toHaveBeenNthCalledWith(1, {
      serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
      networkName,
      required: true,
    });
    expect(runtime.reconcileTraefikLabels).toHaveBeenCalledWith({
      serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
      desiredLabels: {},
    });
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenCalledWith({
      networkName: legacyNetworkName,
      required: false,
    });
  });

  it("keeps private siblings on the same App Group network without publishing them through Traefik", async () => {
    const appGroup = deployedAppGroup();
    appGroup.singleApps.push({
      id: "66666666-6666-4666-8666-666666666666",
      name: "internal-api",
      pendingDeletion: false,
      httpEndpoints: [],
    });
    const { runtime, service } = serviceFor([appGroup]);

    await service.reconcileBatch();

    const networkName = `rp-appgroup-${appGroup.id}`;
    expect(runtime.reconcileServiceNetwork).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        serviceName: "rp_11111111_1111_4111_8111_111111111111_internal_api",
        networkName,
        required: true,
      }),
    );
    expect(runtime.reconcileTraefikLabels).toHaveBeenNthCalledWith(2, {
      serviceName: "rp_11111111_1111_4111_8111_111111111111_internal_api",
      desiredLabels: {},
    });
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledTimes(1);
  });

  it("preserves the legacy two-network topology while a v0.1.x artifact remains current", async () => {
    const appGroup = deployedAppGroup(undefined, "legacy");
    const { runtime, service } = serviceFor([appGroup]);

    await service.reconcileBatch();

    const legacyNetworkName = `rp-ingress-${appGroup.id}`;
    expect(runtime.reconcileAppGroupNetwork).not.toHaveBeenCalled();
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenCalledWith({
      networkName: legacyNetworkName,
      required: true,
    });
    expect(runtime.reconcileServiceNetwork).toHaveBeenCalledWith({
      serviceName: "rp_11111111_1111_4111_8111_111111111111_web_app",
      networkName: legacyNetworkName,
      required: true,
    });
    expect(runtime.reconcileTraefikLabels.mock.calls[0]?.[0]).toMatchObject({
      desiredLabels: { "traefik.swarm.network": legacyNetworkName },
    });
  });

  it("migrates a successful pre-v0.2 networkless deployment away from shared ingress", async () => {
    const appGroup = deployedAppGroup(undefined, "pre-v020");
    const { runtime, service } = serviceFor([appGroup]);

    const result = await service.reconcileBatch();
    const networkName = `rp-appgroup-${appGroup.id}`;
    const legacyNetworkName = `rp-ingress-${appGroup.id}`;
    const serviceName = "rp_11111111_1111_4111_8111_111111111111_web_app";

    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith({
      networkName,
      traefikRequired: true,
    });
    expect(runtime.reconcileServiceNetwork).toHaveBeenNthCalledWith(1, {
      serviceName,
      networkName,
      required: true,
    });
    expect(runtime.reconcileTraefikLabels.mock.calls[0]?.[0]).toMatchObject({
      serviceName,
      desiredLabels: {
        "traefik.swarm.network": networkName,
      },
    });
    expect(runtime.detachServiceFromPreV020SharedIngress).toHaveBeenCalledWith({
      serviceName,
    });
    expect(runtime.reconcileLegacyIngressNetwork).toHaveBeenLastCalledWith({
      networkName: legacyNetworkName,
      required: false,
    });
    expect(result).toEqual({ checked: 1, changed: 1, failed: 0 });
  });

  it("does not auto-migrate a malformed deployment that already declares networks", async () => {
    const appGroup = deployedAppGroup();
    appGroup.deployments[0].renderedStack = `services:\n  web_app:\n    image: nginx:alpine\nnetworks:\n  default:\n    external: true\n    name: unrelated-network\n`;
    const { runtime, service } = serviceFor([appGroup]);

    const result = await service.reconcileBatch();

    expect(runtime.reconcileAppGroupNetwork).not.toHaveBeenCalled();
    expect(runtime.reconcileServiceNetwork).not.toHaveBeenCalled();
    expect(runtime.reconcileTraefikLabels).not.toHaveBeenCalled();
    expect(result).toEqual({ checked: 0, changed: 0, failed: 1 });
  });

  it("reports runtime reconciliation failure without stopping the batch", async () => {
    const first = deployedAppGroup();
    const second = deployedAppGroup("22222222-2222-4222-8222-222222222222");
    const { runtime, service } = serviceFor([first, second]);
    runtime.reconcileTraefikLabels
      .mockResolvedValueOnce({ changed: false, success: false })
      .mockResolvedValueOnce({ changed: true, success: true });

    const result = await service.reconcileBatch();

    expect(runtime.reconcileTraefikLabels).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ checked: 2, changed: 1, failed: 1 });
  });
});

describe("IngressReconcilerService domain ownership boundary (#204)", () => {
  it("removes public routing for an unverified custom domain even if old deployment had a router", async () => {
    const appGroup = deployedAppGroup();
    Object.assign(appGroup.singleApps[0].httpEndpoints[0].domains[0], {
      type: "Custom",
      customRootDomain: null,
    });
    const { runtime, service } = serviceFor([appGroup]);
    await service.reconcileBatch({ appGroupId: appGroup.id });
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenCalledWith(expect.objectContaining({
      traefikRequired: false,
    }));
    expect(runtime.reconcileTraefikLabels).toHaveBeenCalledWith(expect.objectContaining({
      desiredLabels: {},
    }));
  });
});

describe("#394 stopped/running/redeploy ingress lifecycle", () => {
  it("removes public routing when stopped, restores it only while running, then removes it after app stop", async () => {
    const initial = deployedAppGroup();
    const group = {
      ...initial,
      runtimeState: "Stopped",
      singleApps: initial.singleApps.map((app) => ({ ...app, runtimeState: "Running" })),
    };
    const { runtime, service } = serviceFor([group]);
    const serviceName = "rp_11111111_1111_4111_8111_111111111111_web_app";
    const networkName = `rp-appgroup-${group.id}`;

    // The stopped deployment never leaks a public router, even with a DNS-valid domain.
    await service.reconcileBatch({ appGroupId: group.id });
    expect(runtime.reconcileTraefikLabels).toHaveBeenLastCalledWith({ serviceName, desiredLabels: {} });
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenLastCalledWith({ networkName, traefikRequired: false });

    // A new running state is reconciled from current tenant-owned domain bindings.
    group.runtimeState = "Running";
    await service.reconcileBatch({ appGroupId: group.id });
    const published = runtime.reconcileTraefikLabels.mock.lastCall?.[0];
    expect(published?.serviceName).toBe(serviceName);
    expect(published?.desiredLabels["traefik.http.routers.rp-44444444-4444-4444-8444-444444444444-55555555-5555-4555-8555-555555555555-http.rule"]).toBe("Host(`app.example.com`)");
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenLastCalledWith({ networkName, traefikRequired: true });

    // Once the app is stopped, the reconciler revokes its router again.
    group.singleApps[0].runtimeState = "Stopped";
    await service.reconcileBatch({ appGroupId: group.id });
    expect(runtime.reconcileTraefikLabels).toHaveBeenLastCalledWith({ serviceName, desiredLabels: {} });
    expect(runtime.reconcileAppGroupNetwork).toHaveBeenLastCalledWith({ networkName, traefikRequired: false });
    expect(runtime.reconcileTraefikLabels).toHaveBeenCalledTimes(3);
  });
});
