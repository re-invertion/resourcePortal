import { remoteLanAuthorizationExpiry } from "./remote-lan-authorization-lease";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { spawn } from "node:child_process";
import { PrismaService } from "../prisma/prisma.service";
import { gateStackName } from "./network-runtime-names";
import { containsIpv4, parseIpv4Cidr } from "./network-addressing";
import { validateNodeLanSnapshot, type NodeLanAttachment } from "./remote-lan-node-policy";
import { normalizeSwarmCapabilityAdd } from "./swarm-capabilities";
import {verifiedManagedLan} from "./remote-lan-addressing";

const POLICY_ENV = "RESOURCEPORTAL_REMOTE_LAN_NODES_B64";
const NODE_WITHHELD_REASONS = {
  gate: "Gate is not ready",
  network: "Tenant Network is not ready",
  app: "Application is not ready for Remote LAN",
  authorization: "Remote LAN authorization is invalid",
  observation: "Gate LAN observation is missing or stale",
  staleContinuity: "Gate LAN observation is stale and no valid authorization grant remains",
  subnet: "Managed Gate LAN subnet changed",
  gateway: "Remote LAN gateway runtime is unavailable",
} as const;
const NODE_WITHHELD_REASON_SET = new Set<string>(Object.values(NODE_WITHHELD_REASONS));
class NodePolicyWithheldError extends Error {
  constructor(readonly reason: string) { super(reason); }
}
function canonicalNodeAttachment(item: NodeLanAttachment): NodeLanAttachment {
  return {
    attachmentId: item.attachmentId,
    tenantId: item.tenantId,
    singleAppId: item.singleAppId,
    gateId: item.gateId,
    networkName: item.networkName,
    overlayCidr: item.overlayCidr,
    lanCidr: item.lanCidr,
    gatewayOverlayIp: item.gatewayOverlayIp,
    macAddress: item.macAddress,
    configurationRevision: item.configurationRevision,
    uplinkMode: item.uplinkMode,
    addressMode: item.addressMode,
    staticAddress: item.staticAddress,
    staticGateway: item.staticGateway,
  };
}

/**
 * Node-local Ethernet connections require BOTH a valid tenant attachment
 * and a RUNNING, uniquely identified Gate task connected to that exact
 * tenant overlay. A Site VPN grant is never interpreted as L2 authorization.
 *
 * This controller is dormant until the full dataplane passes certification.
 * A missing flag always publishes an empty snapshot to revoke old grants.
 */
@Injectable()
export class RemoteLanNodeReconcilerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  protected docker(args: string[]): Promise<string> | string {
    const context = this.config.get<string>("DOCKER_CONTEXT");
    return new Promise((resolve, reject) => {
      const child = spawn("docker", context ? ["--context", context, ...args] : args,
        { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "", settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(stdout.trim());
      };
      const timer = setTimeout(() => {
        stderr += (stderr ? "\n" : "") + "docker command timed out";
        child.kill("SIGTERM");
      }, 15_000);
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", error => finish(new Error("LAN agent Docker operation failed: " + error.message)));
      child.on("close", (code, signal) => {
        if (code !== 0) finish(new Error("LAN agent Docker operation failed: " +
          (stderr.trim() || (signal ? "signal " + signal : String(code)))));
        else finish();
      });
    });
  }

  protected async pauseForGatewayTaskChange(): Promise<void> {
    await new Promise<void>(resolve => setTimeout(resolve, 1_000));
  }

  private async taskGatewayIp(gateId: string, networkName: string, overlayCidr: string): Promise<string> {
    const network = parseIpv4Cidr(overlayCidr);
    if (!network || !/^rp-network-[0-9a-f-]{36}$/i.test(networkName))
      throw new Error("Invalid tenant overlay identity");
    const dockerNetworkId = await this.docker(["network", "inspect", networkName,
      "--format", "{{.ID}}"]);
    if (!/^[a-z0-9]{12,64}$/i.test(dockerNetworkId))
      throw new Error("Missing Docker network identity");
    const serviceName = gateStackName(gateId) + "_gateway";
    // Swarm's replacement task can briefly be absent from the overlay even
    // after desired-state=running. Re-observe a bounded number of times; a
    // missing/ambiguous address never authorizes a stale or guessed endpoint.
    const observations: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const taskIds = (await this.docker(["service", "ps", "-q", "--no-trunc",
        "--filter", "desired-state=running", serviceName])).split(/\s+/).filter(Boolean);
      const valid: string[] = [];
      let running = 0;
      let disappeared = 0;
      for (const id of taskIds) {
        if (!/^[a-z0-9]{12,64}$/i.test(id)) throw new Error("Untrusted Gate Swarm task ID");
        let task: {
          Status?: { State?: string };
          NetworksAttachments?: Array<{ Network?: { ID?: string }; Addresses?: string[] }>;
        };
        try {
          task = JSON.parse(await this.docker(["inspect", "--type", "task", id,
            "--format", "{{json .}}"])) as typeof task;
        } catch (error) {
          // Tasks can disappear between service ps and inspect during a
          // legitimate rolling update; every other Docker error is fatal.
          if (!/(?:no such (?:task|object)|task .* not found)/i.test(String(error))) throw error;
          disappeared++;
          continue;
        }
        if (task.Status?.State !== "running") continue;
        running++;
        const matches = (task.NetworksAttachments ?? [])
          .filter(item => item.Network?.ID === dockerNetworkId)
          .flatMap(item => item.Addresses ?? [])
          .map(address => address.split("/")[0])
          .filter(address => containsIpv4(network, address) &&
            parseIpv4Cidr(address + "/32")?.network !== network.network &&
            parseIpv4Cidr(address + "/32")?.network !== network.broadcast);
        valid.push(...matches);
      }
      if (valid.length === 1) return valid[0];
      observations.push("attempt=" + (attempt + 1) +
        ",tasks=" + taskIds.length + ",running=" + running +
        ",addresses=" + valid.length + ",disappeared=" + disappeared);
      if (attempt < 2) await this.pauseForGatewayTaskChange();
    }
    // Diagnostic counts identify the transient failure mode without
    // publishing stale network identity, secret keys or unverified L2 grants.
    throw new Error("LAN policy requires exactly one running Gate task address on the overlay (" +
      observations.join("; ") + ")");

  }

  /**
   * A failed database authorization check must NOT preserve previously
   * distributed L2 grants. Revoke the node service policy on any error.
   */
  async reconcile() {
    try {
      return await this.reconcileAuthorized();
    } catch (error) {
      try {
        await this.revokeNodeGrants();
      } catch (revokeError) {
        throw new Error("Remote LAN authorization failed and node revocation was not confirmed: " +
          String(revokeError), { cause: error });
      }
      throw error;
    }
  }

  private async revokeNodeGrants() {
    const stack = this.config.get<string>("RESOURCEPORTAL_CONTROL_PLANE_STACK_NAME",
      "resourceportal-control-plane");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(stack))
      throw new Error("Invalid control-plane stack for emergency LAN revocation");
    const name = stack + "_remote-lan-node";
    const current = JSON.parse(await this.docker(["service", "inspect", name,
      "--format", "{{json .Spec.TaskTemplate.ContainerSpec.Env}}"]) || "[]") as unknown;
    if (!Array.isArray(current) || !current.every(item => typeof item === "string"))
      throw new Error("Cannot verify current node policy during emergency revocation");
    const policy = POLICY_ENV + "=" + Buffer.from(
      JSON.stringify({ version: 1, attachments: [] }), "utf8").toString("base64");
    const off = "RP_REMOTE_LAN_NODE_ENABLED=false";
    if (current.includes(policy) && current.includes(off)) return;
    const removes = [POLICY_ENV, "RP_REMOTE_LAN_NODE_ENABLED"].filter(key =>
      current.some(value => value.startsWith(key + "=")));
    await this.docker(["service", "update", "--detach=false",
      ...removes.flatMap(key => ["--env-rm", key]),
      "--env-add", policy, "--env-add", off, name]);
  }

  /**
   * Docker Stack cap_add is not sufficient proof of effective Swarm task
   * permissions. Set and re-read the service spec before enabling L2.
   */
  private async ensureNodeCapabilities(serviceName: string) {
    const required = ["NET_ADMIN", "SYS_ADMIN", "SYS_PTRACE"];
    const inspect = ["service", "inspect", serviceName, "--format",
      "{{json .Spec.TaskTemplate.ContainerSpec.CapabilityAdd}}"];
    const read = async () => normalizeSwarmCapabilityAdd(
      JSON.parse(await this.docker(inspect) || "null") as unknown);
    const current = await read();
    const missing = required.filter(cap => !current.includes(cap));
    if (missing.length) {
      // A capability upgrade restarts Swarm tasks. Never let that restart
      // load an old privileged LAN policy before the fresh tenant checks
      // and service environment rollout have completed.
      await this.revokeNodeGrants();
      await this.docker(["service", "update", "--detach=false",
        ...missing.flatMap(cap => ["--cap-add",cap]), serviceName]);
    }
    const actual = await read();
    if (!required.every(cap => actual.includes(cap)))
      throw new Error("Remote LAN node capabilities were not applied to Swarm service");
  }

  private async reconcileAuthorized() {
    const featureOn = this.config.get<string>("REMOTE_LAN_L2_ENABLED") === "true";
    const rows = featureOn ? await this.prisma.remoteLanAttachment.findMany({
      where: { status: { in: ["Provisioning", "Active"] } },
      include: {
        gate: true,
        network: true,
        singleApp: { include: { appGroup: true } },
      },
      orderBy: { createdAt: "asc" },
    }) : [];
    const stack = this.config.get<string>("RESOURCEPORTAL_CONTROL_PLANE_STACK_NAME",
      "resourceportal-control-plane");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(stack))
      throw new Error("Invalid control-plane Swarm stack name");
    const serviceName = stack + "_remote-lan-node";

    let current: string[] = [];
    const existing = new Map<string, NodeLanAttachment>();
    if (featureOn) {
      const decoded = JSON.parse(await this.docker(["service", "inspect", serviceName,
        "--format", "{{json .Spec.TaskTemplate.ContainerSpec.Env}}"]) || "[]") as unknown;
      if (!Array.isArray(decoded) || !decoded.every(value => typeof value === "string"))
        throw new Error("Invalid node LAN service environment");
      current = decoded;
      const encoded = current.find(value => value.startsWith(POLICY_ENV + "="));
      if (encoded) {
        if (encoded.length > 300_000)
          throw new Error("Untrusted existing node LAN snapshot");
        let snapshot: unknown;
        try {
          snapshot = JSON.parse(Buffer.from(encoded.slice(POLICY_ENV.length + 1),
            "base64").toString("utf8")) as unknown;
        } catch {
          throw new Error("Untrusted existing node LAN snapshot");
        }
        for (const item of validateNodeLanSnapshot(snapshot))
          existing.set(item.attachmentId, canonicalNodeAttachment(item));
      }
    }

    const managedObservationStale = (row: (typeof rows)[number]): boolean => {
      if (row.uplinkMode !== "ManagedSharedUplink") return false;
      try {
        const observed = verifiedManagedLan(row.gateId, row.lanInterface,
          row.gate.observedLan, row.gate.observedLanAt);
        return observed.networkCidr !== row.lanCidr;
      } catch { return true; }
    };
    const writeLastError = async (row: (typeof rows)[number], reason: string | null) => {
      const currentReason = row.lastError ?? null;
      if (currentReason === reason) return;
      if (reason === null && (currentReason === null || !NODE_WITHHELD_REASON_SET.has(currentReason)))
        return;
      await this.prisma.remoteLanAttachment.updateMany({
        where: {
          id: row.id, tenantId: row.tenantId,
          ...(row.configurationRevision === undefined
            ? {} : { configurationRevision: row.configurationRevision }),
          status: { in: ["Provisioning", "Active"] },
        },
        data: { lastError: reason },
      });
    };
    const preserveStale = (row: (typeof rows)[number], item: NodeLanAttachment, now: number) => {
      if (row.status !== "Active" || row.gate.revokedAt) return false;
      if (row.gate.tenantId !== row.tenantId || row.network.tenantId !== row.tenantId ||
          row.singleApp.appGroup.tenantId !== row.tenantId ||
          row.singleApp.pendingDeletion || row.singleApp.desiredReplicas !== 1)
        return false;
      if (!["Ready", "Error"].includes(row.gate.status) || row.network.status !== "Ready")
        return false;
      if (!["gate-l2-v3", "gate-l2-v4"].includes(row.gate.agentVersion ?? "") ||
          !row.gate.serverTunnelAddress || !row.gate.clientTunnelAddress)
        return false;
      if (remoteLanAuthorizationExpiry({ ...row.gate, gateId: row.gate.id }, {
        attachmentId: row.id, tenantId: row.tenantId, gateId: row.gateId,
        singleAppId: row.singleAppId, networkId: row.networkId,
        macAddress: row.macAddress, configurationRevision: row.configurationRevision,
      }, now) === null) return false;
      return item.tenantId === row.tenantId &&
        item.gateId === row.gateId && item.singleAppId === row.singleAppId &&
        item.configurationRevision === row.configurationRevision &&
        item.macAddress.toLowerCase() === row.macAddress.toLowerCase() &&
        item.networkName === row.network.swarmNetworkName &&
        item.overlayCidr === row.network.overlayCidr &&
        item.lanCidr === row.lanCidr &&
        item.addressMode === row.addressMode &&
        item.staticAddress === row.staticAddress &&
        item.staticGateway === row.staticGateway &&
        item.uplinkMode === row.uplinkMode;
    };
    const assertFreshRowAuthorized = (row: (typeof rows)[number]) => {
      if (row.gate.tenantId !== row.tenantId || row.network.tenantId !== row.tenantId ||
          row.singleApp.appGroup.tenantId !== row.tenantId ||
          row.gate.revokedAt ||
          ["Deleting", "Revoked"].includes(row.gate.status))
        throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.authorization);
      if (row.gate.status !== "Ready")
        throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.gate);
      if (row.network.status !== "Ready")
        throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.network);
      if (row.singleApp.pendingDeletion || row.singleApp.desiredReplicas !== 1)
        throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.app);
      if (!["gate-l2-v3", "gate-l2-v4"].includes(row.gate.agentVersion ?? "") ||
          !row.gate.serverTunnelAddress || !row.gate.clientTunnelAddress)
        throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.authorization);
    };

    const gatewayIp = new Map<string, string>();
    const records: NodeLanAttachment[] = [];
    const now = Date.now();
    let staleSeen = false;
    for (const row of rows) {
      if (managedObservationStale(row)) {
        staleSeen = true;
        const item = existing.get(row.id);
        if (item && preserveStale(row, item, now)) {
          records.push(item);
          await writeLastError(row, null);
        } else {
          await writeLastError(row, NODE_WITHHELD_REASONS.staleContinuity);
        }
        continue;
      }
      try {
        assertFreshRowAuthorized(row);
        if (row.uplinkMode === "ManagedSharedUplink") {
          let segment;
          try {
            segment = verifiedManagedLan(row.gateId, row.lanInterface,
              row.gate.observedLan, row.gate.observedLanAt);
          } catch {
            throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.observation);
          }
          if (segment.networkCidr !== row.lanCidr)
            throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.subnet);
        }
        const key = row.gateId + ":" + row.networkId;
        if (!gatewayIp.has(key)) {
          try {
            gatewayIp.set(key, await this.taskGatewayIp(row.gateId,
              row.network.swarmNetworkName, row.network.overlayCidr));
          } catch {
            throw new NodePolicyWithheldError(NODE_WITHHELD_REASONS.gateway);
          }
        }
        records.push(canonicalNodeAttachment({
          attachmentId: row.id,
          tenantId: row.tenantId,
          singleAppId: row.singleAppId,
          gateId: row.gateId,
          networkName: row.network.swarmNetworkName,
          overlayCidr: row.network.overlayCidr,
          lanCidr: row.lanCidr,
          gatewayOverlayIp: gatewayIp.get(key)!,
          macAddress: row.macAddress,
          configurationRevision: row.configurationRevision,
          uplinkMode: row.uplinkMode as "DedicatedUnnumbered"|"ManagedSharedUplink",
          addressMode: row.addressMode as "DHCP"|"Static",
          staticAddress: row.staticAddress, staticGateway: row.staticGateway,
        }));
        await writeLastError(row, null);
      } catch (error) {
        await writeLastError(row, error instanceof NodePolicyWithheldError
          ? error.reason : NODE_WITHHELD_REASONS.authorization);
      }
    }

    const snapshot = { version: 1, attachments: records };
    validateNodeLanSnapshot(snapshot);
    const encoded = Buffer.from(JSON.stringify(snapshot), "utf8").toString("base64");

    if (!featureOn) {
      // An older platform may lack the new service. When disabled and empty,
      // there is nothing to revoke. When enabled, missing service blocks rollout.
      try {
        const decoded = JSON.parse(await this.docker(["service", "inspect", serviceName,
          "--format", "{{json .Spec.TaskTemplate.ContainerSpec.Env}}"]) || "[]") as unknown;
        if (!Array.isArray(decoded) || !decoded.every(v => typeof v === "string"))
          throw new Error("Invalid node LAN service environment");
        current = decoded;
      } catch (error) {
        // An older stack may genuinely lack the service. Docker outages or
        // permission failures must NOT be misreported as safe revocation.
        if (records.length === 0 &&
            /(?:no such service|service .* not found)/i.test(String(error)))
          return { changed: false, attachments: 0, agentTasks: 0, disabled: true };
        throw error;
      }
    }
    const shouldEnable = featureOn && records.length > 0;
    if (shouldEnable) {
      await this.ensureNodeCapabilities(serviceName);
      // Capability changes restart the Swarm service. ensureNodeCapabilities
      // first revokes any old grants, so the environment read above is stale.
      const refreshed = JSON.parse(await this.docker(["service", "inspect", serviceName,
        "--format", "{{json .Spec.TaskTemplate.ContainerSpec.Env}}"]) || "[]") as unknown;
      if (!Array.isArray(refreshed) || !refreshed.every(v => typeof v === "string"))
        throw new Error("Cannot verify LAN node policy after capability reconciliation");
      current = refreshed;
    }
    const enableKey = "RP_REMOTE_LAN_NODE_ENABLED";
    const updates = [
      POLICY_ENV + "=" + encoded,
      enableKey + "=" + (shouldEnable ? "true" : "false"),
    ];
    const changed = updates.some(value => !current.includes(value));
    if (changed) {
      const removals = [POLICY_ENV, enableKey].filter(key =>
        current.some(value => value.startsWith(key + "=")));
      await this.docker(["service", "update", "--detach=false",
        ...removals.flatMap(key => ["--env-rm", key]),
        ...updates.flatMap(value => ["--env-add", value]),
        serviceName]);
    }
    const states = (await this.docker(["service", "ps", "--filter", "desired-state=running",
      "--format", "{{.CurrentState}}", serviceName])).split("\n").filter(Boolean);
    if (shouldEnable &&
        (!states.length || !states.every(state => /^Running(?:\s|$)/.test(state))))
      throw new Error("Remote LAN node agent did not converge on Swarm nodes");
    return {
      changed, attachments: records.length, agentTasks: states.length,
      disabled: !shouldEnable,
      ...(featureOn && (records.length === 0 || staleSeen) ? { degraded: true } : {}),
    };
  }
}
