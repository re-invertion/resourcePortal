import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { spawn } from "node:child_process";
import { ObservedRuntimeService } from "../app-groups/runtime-drift";
import {
  appGroupNetworkName,
  legacyAppGroupIngressNetworkName,
} from "./traefik-routing";

type RuntimeResult = {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
};

@Injectable()
export class StackRuntimeService {
  constructor(private readonly config: ConfigService) {}

  async reconcileTenantNetwork(input: {
    networkName: string;
    subnet: string;
    networkId: string;
    tenantId: string;
  }, beforeMutation?: () => Promise<void>) {
    const network = await this.inspectNetwork(input.networkName);
    if (network.success) {
      return { success: true, changed: false };
    }
    if (!network.missing) {
      return { success: false, changed: false, error: network.error };
    }

    await beforeMutation?.();

    const create = await this.runDocker([
      "network",
      "create",
      "--driver",
      "overlay",
      "--attachable",
      "--opt",
      "encrypted",
      "--subnet",
      input.subnet,
      "--label",
      "resourceportal.managed=true",
      "--label",
      "resourceportal.network.kind=tenant-network",
      "--label",
      `resourceportal.network.id=${input.networkId}`,
      "--label",
      `resourceportal.tenant-id=${input.tenantId}`,
      input.networkName,
    ]);
    return create.exitCode === 0
      ? { success: true, changed: true }
      : {
          success: false,
          changed: false,
          error:
            create.stderr ||
            create.stdout ||
            `docker network create ${input.networkName} failed`,
        };
  }

  async removeAppGroupRuntime(appGroupId: string) {
    const stackName = `rp_${appGroupId.replaceAll("-", "_")}`;
    const removeStack = await this.runDocker(["stack", "rm", stackName]);
    if (
      removeStack.exitCode !== 0 &&
      !this.isMissingStack(removeStack.stderr, removeStack.stdout)
    ) {
      return {
        success: false,
        changed: false,
        error:
          removeStack.stderr ||
          removeStack.stdout ||
          `docker stack rm ${stackName} failed`,
      };
    }

    const appGroupNetwork = await this.removeAppGroupNetwork(
      appGroupNetworkName(appGroupId),
    );
    if (!appGroupNetwork.success) return appGroupNetwork;

    const legacyIngress = await this.removeLegacyIngressNetwork(
      legacyAppGroupIngressNetworkName(appGroupId),
    );
    if (!legacyIngress.success) return legacyIngress;

    return {
      success: true,
      changed:
        removeStack.exitCode === 0 ||
        appGroupNetwork.changed ||
        legacyIngress.changed,
    };
  }

  /**
   * Release a deleted App Group's physical GPU only after all Swarm nodes
   * confirm no stack services or nonterminal tasks. Unknown nodes fail closed.
   */
  async verifyRemovedGpuAppGroupRuntime(appGroupId: string): Promise<boolean> {
    const stackName = "rp_" + appGroupId.replaceAll("-", "_");
    const nodes = await this.runDocker([
      "node", "ls", "--format", "{{.ID}}|{{.Status}}|{{.Availability}}",
    ]);
    if (nodes.exitCode !== 0 || !nodes.stdout.trim()) return false;
    const ids: string[] = [];
    for (const line of nodes.stdout.split("\n").filter(Boolean)) {
      const [rawNodeId, state, availability] = line.split("|");
      // Docker node ls may suffix the local manager with a star.
      const nodeId = rawNodeId?.trim().replace(/\s+\*$/, "");
      if (!nodeId || !/^[a-z0-9]{20,40}$/i.test(nodeId) ||
          state !== "Ready" || availability !== "Active") return false;
      ids.push(nodeId);
    }
    if (!ids.length || ids.length > 128) return false;

    const services = await this.runDocker([
      "service", "ls", "--filter", "label=com.docker.stack.namespace=" + stackName,
      "--format", "{{.ID}}",
    ]);
    if (services.exitCode !== 0 || services.stdout.trim()) return false;

    for (const nodeId of ids) {
      const tasks = await this.runDocker([
        "node", "ps", nodeId, "--no-trunc",
        "--format", "{{.Name}}|{{.CurrentState}}",
      ]);
      if (tasks.exitCode !== 0) return false;
      for (const line of tasks.stdout.split("\n").filter(Boolean)) {
        const [name, state] = line.split("|");
        if (!name?.startsWith(stackName + "_")) continue;
        if (!state || !/^(?:Shutdown|Complete|Failed|Rejected)\b/i.test(state)) {
          return false;
        }
      }
    }
    return true;
  }

  async removeTenantNetwork(networkName: string) {
    const network = await this.inspectNetwork(networkName);
    if (!network.success) {
      return network.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: network.error };
    }
    const remove = await this.runDocker(["network", "rm", networkName]);
    if (remove.exitCode !== 0 && !this.isMissingNetwork(remove.stderr)) {
      return {
        success: false,
        changed: false,
        error:
          remove.stderr ||
          remove.stdout ||
          `docker network rm ${networkName} failed`,
      };
    }
    return { success: true, changed: true };
  }

  async scaleServices(
    services: Array<{
      stackName: string;
      serviceName: string;
      replicas: number;
    }>,
    beforeMutation?: () => Promise<void>,
  ) {
    const results: RuntimeResult[] = [];

    for (const service of services) {
      await beforeMutation?.();
      results.push(
        await this.runDocker([
          "service",
          "scale",
          `${service.stackName}_${service.serviceName}=${service.replicas}`,
        ]),
      );
    }

    return results;
  }

  async restartServices(
    services: Array<{ stackName: string; serviceName: string }>,
    waitForConvergence = false,
    beforeMutation?: () => Promise<void>,
  ) {
    const results: RuntimeResult[] = [];

    for (const service of services) {
      await beforeMutation?.();
      results.push(
        await this.runDocker([
          "service",
          "update",
          "--force",
          ...(waitForConvergence ? ["--detach=false"] : []),
          `${service.stackName}_${service.serviceName}`,
        ]),
      );
    }

    return results;
  }

  async reconcileTraefikLabels(input: {
    serviceName: string;
    desiredLabels: Record<string, string>;
  }) {
    const inspect = await this.runDocker([
      "service",
      "inspect",
      input.serviceName,
      "--format",
      "{{json .Spec.Labels}}",
    ]);

    if (inspect.exitCode !== 0) {
      return {
        success: false,
        changed: false,
        error:
          inspect.stderr ||
          inspect.stdout ||
          `docker service inspect ${input.serviceName} failed`,
      };
    }

    let current: Record<string, string>;
    try {
      const parsed = JSON.parse(inspect.stdout || "{}") as Record<
        string,
        unknown
      >;
      current = Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    } catch {
      return {
        success: false,
        changed: false,
        error: `Unable to parse Docker service labels for ${input.serviceName}`,
      };
    }

    const currentTraefik = Object.fromEntries(
      Object.entries(current).filter(([key]) => key.startsWith("traefik.")),
    );
    const desiredTraefik = Object.fromEntries(
      Object.entries(input.desiredLabels).filter(([key]) =>
        key.startsWith("traefik."),
      ),
    );

    const removeKeys = Object.keys(currentTraefik).filter(
      (key) => !(key in desiredTraefik),
    );
    const addOrUpdate = Object.entries(desiredTraefik).filter(
      ([key, value]) => currentTraefik[key] !== value,
    );

    if (removeKeys.length === 0 && addOrUpdate.length === 0) {
      return { success: true, changed: false };
    }

    const args = ["service", "update"];
    for (const key of removeKeys) {
      args.push("--label-rm", key);
    }
    for (const [key, value] of addOrUpdate) {
      args.push("--label-add", `${key}=${value}`);
    }
    args.push(input.serviceName);

    const update = await this.runDocker(args);
    return update.exitCode === 0
      ? { success: true, changed: true }
      : {
          success: false,
          changed: false,
          error:
            update.stderr ||
            update.stdout ||
            `docker service update ${input.serviceName} labels failed`,
        };
  }

  async reconcileAppGroupNetwork(input: {
    networkName: string;
    traefikRequired: boolean;
  }, beforeMutation?: () => Promise<void>) {
    this.assertManagedAppGroupNetwork(input.networkName);
    const ensured = await this.ensureAppGroupNetwork(input.networkName, beforeMutation);
    if (!ensured.success) return ensured;

    const membership = await this.reconcileTraefikNetworkMembership(
      input.networkName,
      input.traefikRequired,
      beforeMutation,
    );
    if (!membership.success) {
      return {
        success: false,
        changed: ensured.changed || membership.changed,
        error: membership.error,
      };
    }
    return {
      success: true,
      changed: ensured.changed || membership.changed,
    };
  }

  async reconcileLegacyIngressNetwork(input: {
    networkName: string;
    required: boolean;
  }, beforeMutation?: () => Promise<void>) {
    this.assertManagedLegacyIngressNetwork(input.networkName);
    return input.required
      ? this.ensureLegacyIngressNetwork(input.networkName, beforeMutation)
      : this.removeLegacyIngressNetwork(input.networkName, beforeMutation);
  }

  async reconcileServiceNetwork(input: {
    serviceName: string;
    networkName: string;
    required: boolean;
  }, beforeMutation?: () => Promise<void>) {
    this.assertManagedTenantNetwork(input.networkName);
    const network = await this.inspectNetwork(input.networkName);
    if (!network.success) {
      return !input.required && network.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: network.error };
    }

    const serviceNetworks = await this.inspectServiceNetworks(
      input.serviceName,
    );
    if (!serviceNetworks.success) {
      return {
        success: false,
        changed: false,
        error: serviceNetworks.error,
      };
    }
    const attached = serviceNetworks.networkIds.includes(network.networkId);
    if (attached === input.required) {
      return { success: true, changed: false };
    }

    await beforeMutation?.();

    const update = await this.runDocker([
      "service",
      "update",
      input.required ? "--network-add" : "--network-rm",
      input.networkName,
      input.serviceName,
    ]);
    return update.exitCode === 0
      ? { success: true, changed: true }
      : {
          success: false,
          changed: false,
          error:
            update.stderr ||
            update.stdout ||
            `docker service update ${input.serviceName} network membership failed`,
        };
  }

  async detachServiceFromPreV020SharedIngress(input: { serviceName: string }, beforeMutation?: () => Promise<void>) {
    const networkName = this.preV020SharedIngressNetworkName();
    const network = await this.inspectNetwork(networkName);
    if (!network.success) {
      return network.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: network.error };
    }

    const serviceNetworks = await this.inspectServiceNetworks(
      input.serviceName,
    );
    if (!serviceNetworks.success) {
      return {
        success: false,
        changed: false,
        error: serviceNetworks.error,
      };
    }
    if (!serviceNetworks.networkIds.includes(network.networkId)) {
      return { success: true, changed: false };
    }

    await beforeMutation?.();

    const update = await this.runDocker([
      "service",
      "update",
      "--network-rm",
      networkName,
      input.serviceName,
    ]);
    return update.exitCode === 0
      ? { success: true, changed: true }
      : {
          success: false,
          changed: false,
          error:
            update.stderr ||
            update.stdout ||
            `docker service update ${input.serviceName} shared ingress detach failed`,
        };
  }

  private async removeAppGroupNetwork(networkName: string, beforeMutation?: () => Promise<void>) {
    this.assertManagedAppGroupNetwork(networkName);
    const network = await this.inspectNetwork(networkName);
    if (!network.success) {
      return network.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: network.error };
    }

    const membership = await this.reconcileTraefikNetworkMembership(
      networkName,
      false,
      beforeMutation,
    );
    if (!membership.success) return membership;

    await beforeMutation?.();

    const remove = await this.runDocker(["network", "rm", networkName]);
    if (remove.exitCode !== 0 && !this.isMissingNetwork(remove.stderr)) {
      return {
        success: false,
        changed: membership.changed,
        error:
          remove.stderr ||
          remove.stdout ||
          `docker network rm ${networkName} failed`,
      };
    }
    return { success: true, changed: true };
  }

  private async ensureAppGroupNetwork(networkName: string, beforeMutation?: () => Promise<void>) {
    const network = await this.inspectNetwork(networkName);
    if (network.success) {
      return { success: true, changed: false };
    }
    if (!network.missing) {
      return { success: false, changed: false, error: network.error };
    }

    await beforeMutation?.();

    const create = await this.runDocker([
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
    return create.exitCode === 0
      ? { success: true, changed: true }
      : {
          success: false,
          changed: false,
          error:
            create.stderr ||
            create.stdout ||
            `docker network create ${networkName} failed`,
        };
  }

  private async ensureLegacyIngressNetwork(networkName: string, beforeMutation?: () => Promise<void>) {
    let changed = false;
    const network = await this.inspectNetwork(networkName);
    if (!network.success) {
      if (!network.missing) {
        return { success: false, changed: false, error: network.error };
      }
      await beforeMutation?.();
      const create = await this.runDocker([
        "network",
        "create",
        "--driver",
        "overlay",
        "--label",
        "resourceportal.managed=true",
        "--label",
        "resourceportal.network.kind=app-group-ingress-legacy",
        networkName,
      ]);
      if (create.exitCode !== 0) {
        return {
          success: false,
          changed: false,
          error:
            create.stderr ||
            create.stdout ||
            `docker network create ${networkName} failed`,
        };
      }
      changed = true;
    }

    const membership = await this.reconcileTraefikNetworkMembership(
      networkName,
      true,
      beforeMutation,
    );
    if (!membership.success) {
      return {
        success: false,
        changed: changed || membership.changed,
        error: membership.error,
      };
    }
    return {
      success: true,
      changed: changed || membership.changed,
    };
  }

  private async removeLegacyIngressNetwork(networkName: string, beforeMutation?: () => Promise<void>) {
    const network = await this.inspectNetwork(networkName);
    if (!network.success) {
      return network.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: network.error };
    }

    const membership = await this.reconcileTraefikNetworkMembership(
      networkName,
      false,
      beforeMutation,
    );
    if (!membership.success) return membership;

    await beforeMutation?.();

    const remove = await this.runDocker(["network", "rm", networkName]);
    if (remove.exitCode !== 0 && !this.isMissingNetwork(remove.stderr)) {
      return {
        success: false,
        changed: membership.changed,
        error:
          remove.stderr ||
          remove.stdout ||
          `docker network rm ${networkName} failed`,
      };
    }
    return { success: true, changed: true };
  }

  private async reconcileTraefikNetworkMembership(
    networkName: string,
    required: boolean,
    beforeMutation?: () => Promise<void>,
  ) {
    const network = await this.inspectNetwork(networkName);
    if (!network.success) {
      return !required && network.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: network.error };
    }

    const traefik = this.traefikServiceName();
    const serviceNetworks = await this.inspectServiceNetworks(traefik);
    if (!serviceNetworks.success) {
      return !required && serviceNetworks.missing
        ? { success: true, changed: false }
        : { success: false, changed: false, error: serviceNetworks.error };
    }
    const attached = serviceNetworks.networkIds.includes(network.networkId);
    if (attached === required) {
      return { success: true, changed: false };
    }

    await beforeMutation?.();

    const update = await this.runDocker([
      "service",
      "update",
      required ? "--network-add" : "--network-rm",
      networkName,
      traefik,
    ]);
    return update.exitCode === 0
      ? { success: true, changed: true }
      : {
          success: false,
          changed: false,
          error:
            update.stderr ||
            update.stdout ||
            `docker service update ${traefik} failed`,
        };
  }

  private async inspectNetwork(networkName: string) {
    const result = await this.runDocker([
      "network",
      "inspect",
      networkName,
      "--format",
      "{{.Id}}",
    ]);
    const networkId = result.stdout.trim();
    if (result.exitCode === 0 && networkId) {
      return { success: true as const, missing: false, networkId };
    }
    return {
      success: false as const,
      missing: this.isMissingNetwork(result.stderr),
      networkId: "",
      error:
        result.stderr ||
        result.stdout ||
        `docker network inspect ${networkName} failed`,
    };
  }

  private async inspectServiceNetworks(serviceName: string) {
    const result = await this.runDocker([
      "service",
      "inspect",
      serviceName,
      "--format",
      "{{range .Spec.TaskTemplate.Networks}}{{println .Target}}{{end}}",
    ]);
    if (result.exitCode !== 0) {
      return {
        success: false as const,
        missing: this.isMissingService(result.stderr),
        networkIds: [] as string[],
        error:
          result.stderr ||
          result.stdout ||
          `docker service inspect ${serviceName} failed`,
      };
    }
    return {
      success: true as const,
      missing: false as const,
      networkIds: result.stdout.split(/\s+/).filter(Boolean),
    };
  }

  private traefikServiceName() {
    return (
      this.config.get<string>("TRAEFIK_SERVICE_NAME") ??
      "resourceportal-control-plane_traefik"
    );
  }

  private preV020SharedIngressNetworkName() {
    const traefik = this.traefikServiceName();
    const suffix = "_traefik";
    if (!traefik.endsWith(suffix)) {
      throw new Error(
        `Unable to derive pre-v0.2 shared ingress from Traefik service: ${traefik}`,
      );
    }
    return `${traefik.slice(0, -suffix.length)}_rp-ingress`;
  }

  private assertManagedAppGroupNetwork(networkName: string) {
    if (!/^rp-appgroup-[a-z0-9-]+$/.test(networkName)) {
      throw new Error(`Refusing unmanaged App Group network: ${networkName}`);
    }
  }

  private assertManagedLegacyIngressNetwork(networkName: string) {
    if (!/^rp-ingress-[a-z0-9-]+$/.test(networkName)) {
      throw new Error(
        `Refusing unmanaged legacy ingress network: ${networkName}`,
      );
    }
  }

  private assertManagedTenantNetwork(networkName: string) {
    if (
      !/^rp-appgroup-[a-z0-9-]+$/.test(networkName) &&
      !/^rp-ingress-[a-z0-9-]+$/.test(networkName)
    ) {
      throw new Error(`Refusing unmanaged tenant network: ${networkName}`);
    }
  }

  private isMissingNetwork(stderr: string) {
    const normalized = stderr.toLowerCase();
    return (
      normalized.includes("no such network") ||
      normalized.includes("network not found") ||
      /network\s+[^\n]+\s+not found/.test(normalized)
    );
  }

  private isMissingStack(stderr: string, stdout: string) {
    const normalized = `${stderr} ${stdout}`.toLowerCase();
    return (
      normalized.includes("nothing found in stack") ||
      normalized.includes("no such stack") ||
      normalized.includes("stack not found")
    );
  }

  private isMissingService(stderr: string) {
    const normalized = stderr.toLowerCase();
    return (
      normalized.includes("no such service") ||
      normalized.includes("service not found")
    );
  }

  /**
   * Resolve a stack's complete service inventory to immutable service IDs.
   * Only names in the exact authorized snapshots may be touched. Refuse
   * ambiguous namespaces, unknown services and incomplete observations.
   */
  async inspectOwnedOrphanServices(stackName: string, allowedNames: ReadonlySet<string>) {
    if (!/^[a-z0-9_-]{1,128}$/.test(stackName)) return null;
    // Docker service ls has no --no-trunc option (including Docker 29).
    // Treat its usually 12-character IDs only as discovery references.
    const listed = await this.runDocker(["service", "ls", "--format", "{{.ID}}|{{.Name}}"]);
    const labelled = await this.runDocker(["service", "ls", "--filter",
      "label=com.docker.stack.namespace=" + stackName, "--format", "{{.ID}}|{{.Name}}"]);
    if (listed.exitCode !== 0 || labelled.exitCode !== 0) return null;
    const parse = (output: string) => {
      const rows = output.split("\n").filter(Boolean).map(line => {
        const [id, name, extra] = line.split("|");
        return { id, name, extra };
      });
      if (rows.some(row => !/^(?:[a-z0-9]{12}|[a-z0-9]{20,40})$/.test(row.id) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(row.name) || row.extra !== undefined) ||
        // Also reject prefix collisions between full and abbreviated IDs.
        new Set(rows.map(row => row.id.slice(0, 12))).size !== rows.length ||
        new Set(rows.map(row => row.name)).size !== rows.length) return null;
      return rows;
    };
    const all = parse(listed.stdout);
    const owned = parse(labelled.stdout);
    if (!all || !owned) return null;
    const prefix = all.filter(row => row.name.startsWith(stackName + "_"));
    if (prefix.length !== owned.length ||
        owned.some(row => !allowedNames.has(row.name) ||
          !prefix.some(match => match.id === row.id && match.name === row.name))) return null;
    const resolved: Array<{ id: string; name: string }> = [];
    for (const row of owned) {
      // Inspect by the listed reference, then verify the exact returned
      // name, namespace and full immutable ID against the list entry.
      const id = await this.resolveOrphanServiceIdentity(row, stackName);
      if (!id || resolved.some(service => service.id === id)) return null;
      resolved.push({ id, name: row.name });
    }
    return resolved;
  }

  private async resolveOrphanServiceIdentity(row: { id: string; name: string }, stackName: string): Promise<string | null> {
    const inspected = await this.runDocker(["service", "inspect", row.id, "--format", "{{json .}}"]);
    if (inspected.exitCode !== 0) return null;
    try {
      const spec = JSON.parse(inspected.stdout) as { ID?: unknown; Spec?: { Name?: unknown; Labels?: Record<string, unknown> } } | null;
      const id = spec?.ID;
      if (typeof id !== "string" || !/^[a-z0-9]{20,40}$/.test(id) ||
          (row.id.length === 12 ? !id.startsWith(row.id) : id !== row.id) ||
          spec?.Spec?.Name !== row.name ||
          spec.Spec.Labels?.["com.docker.stack.namespace"] !== stackName) return null;
      return id;
    } catch { return null; }
  }

  /** Remove only exact proven service IDs, never a stack, network, volume,
   * secret, config or unknown service. Caller holds the runtime fence. */
  async removeOwnedOrphanServices(stackName: string, allowedNames: ReadonlySet<string>, beforeMutation: () => Promise<void>) {
    const rows = await this.inspectOwnedOrphanServices(stackName, allowedNames);
    if (!rows) return false;
    for (const row of rows) {
      if (await this.resolveOrphanServiceIdentity(row, stackName) !== row.id) return false;
      await beforeMutation();
      const removed = await this.runDocker(["service", "rm", row.id]);
      if (removed.exitCode !== 0) return false;
    }
    return true;
  }

  /** Read-only absence proof. A failed stack-services lookup is NOT proof
   * of absence. Check both the namespace label and all service names. */
  async verifyStackServicesAbsent(stackName: string): Promise<boolean> {
    if (!/^[a-z0-9_-]{1,128}$/.test(stackName)) return false;
    const labelled = await this.runDocker([
      "service", "ls", "--filter", "label=com.docker.stack.namespace=" + stackName, "--format", "{{.ID}}",
    ]);
    if (labelled.exitCode !== 0 || labelled.stdout.trim()) return false;
    const services = await this.runDocker(["service", "ls", "--format", "{{.Name}}"]);
    if (services.exitCode !== 0) return false;
    return services.stdout.split("\n").filter(Boolean).every(name =>
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) && !name.startsWith(stackName + "_"));
  }

  async inspectStackServices(
    stackName: string,
    options: { requireImmutableImage?: boolean; deadline?: number } = {},
  ): Promise<ObservedRuntimeService[] | null> {
    if (options.requireImmutableImage && !/^[a-z0-9_-]{1,128}$/.test(stackName)) return null;
    const result = await this.runDocker([
      "stack",
      "services",
      stackName,
      "--format",
      "{{json .}}",
    ]);

    if (result.exitCode !== 0) {
      return null;
    }

    if (!result.stdout) {
      return [];
    }

    try {
      const services = result.stdout.split("\n").map((line) => {
        const service = JSON.parse(line) as {
          Name?: unknown;
          Image?: unknown;
          Replicas?: unknown;
        };

        if (
          typeof service.Name !== "string" ||
          typeof service.Image !== "string" ||
          typeof service.Replicas !== "string"
        ) {
          throw new Error("Unexpected docker stack services output");
        }

        if (options.requireImmutableImage && !/^\d+\/\d+$/.test(service.Replicas)) throw new Error("Unverified replica summary");
        const replicas = this.parseReplicas(service.Replicas);

        if (replicas === null) {
          throw new Error("Unexpected docker service replica value");
        }

        return {
          name: service.Name,
          image: service.Image,
          runningReplicas: replicas.running,
          desiredReplicas: replicas.desired,
        };
      });
      if (!options.requireImmutableImage) return services;
      // stack services omits the digest even for a pinned ServiceSpec.
      // Never use its display image as immutable identity evidence.
      if (new Set(services.map(service => service.name)).size !== services.length) return null;
      const verified: ObservedRuntimeService[] = [];
      for (const service of services) {
        if (!/^[a-z0-9_-]{1,256}$/.test(service.name) || !service.name.startsWith(stackName + "_") ||
            (options.deadline !== undefined && Date.now() >= options.deadline)) return null;
        const inspected = await this.runDocker(["service", "inspect", service.name, "--format", "{{json .}}"]);
        if (inspected.exitCode !== 0) return null;
        const spec = JSON.parse(inspected.stdout) as {
          ID?: unknown;
          Spec?: {
            Name?: unknown;
            Labels?: Record<string, unknown>;
            Mode?: { Replicated?: { Replicas?: unknown } };
            TaskTemplate?: { ContainerSpec?: { Image?: unknown } };
          };
        };
        const image = spec.Spec?.TaskTemplate?.ContainerSpec?.Image;
        if (typeof spec.ID !== "string" || !/^[a-z0-9]{20,40}$/.test(spec.ID) ||
            spec.Spec?.Name !== service.name ||
            spec.Spec.Labels?.["com.docker.stack.namespace"] !== stackName ||
            spec.Spec.Mode?.Replicated?.Replicas !== service.desiredReplicas ||
            typeof image !== "string" || !/^[^@]+@sha256:[a-f0-9]{64}$/.test(image)) return null;
        verified.push({ ...service, image });
      }
      if (options.deadline !== undefined && Date.now() >= options.deadline) return null;
      return verified;
    } catch {
      return null;
    }
  }

  private parseReplicas(value: string) {
    const [runningRaw, desiredRaw] = value.trim().split("/");
    if (runningRaw === undefined || desiredRaw === undefined) {
      return null;
    }

    const running = Number.parseInt(runningRaw, 10);
    const desired = Number.parseInt(desiredRaw, 10);
    if (
      !Number.isFinite(running) ||
      running < 0 ||
      !Number.isFinite(desired) ||
      desired < 0
    ) {
      return null;
    }
    return { running, desired };
  }

  private runDocker(args: string[]): Promise<RuntimeResult> {
    const dockerContext = this.config.get<string>("DOCKER_CONTEXT");
    const timeoutMs = this.config.get<number>(
      "DOCKER_RUNTIME_OPERATION_TIMEOUT_MS",
      120000,
    );
    const fullArgs = [
      ...(dockerContext ? ["--context", dockerContext] : []),
      ...args,
    ];

    return new Promise((resolve) => {
      const child = spawn("docker", fullArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const command = `docker ${fullArgs.join(" ")}`;
      let settled = false;
      const finish = (result: RuntimeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };
      const finishFromExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ) => {
        finish({
          command,
          exitCode: signal ? 124 : (code ?? 1),
          stdout: this.decode(stdout),
          stderr: signal
            ? `docker runtime command terminated by ${signal}`
            : this.decode(stderr),
        });
      };
      const timeout = setTimeout(() => {
        if (settled) return;
        child.kill("SIGKILL");
        finish({
          command,
          exitCode: 124,
          stdout: this.decode(stdout),
          stderr: `${command} timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => {
        finish({
          command,
          exitCode: 127,
          stdout: this.decode(stdout),
          stderr: error.message,
        });
      });
      child.on("exit", finishFromExit);
      child.on("close", finishFromExit);
    });
  }

  private decode(chunks: Buffer[]) {
    return Buffer.concat(chunks).toString("utf8").trim();
  }
}
