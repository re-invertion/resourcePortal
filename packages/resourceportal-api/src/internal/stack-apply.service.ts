import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDockerContextWithoutRegistryCredentials } from "./isolated-docker-context";
import { parse } from "yaml";
import { deploymentArtifactMatches } from "./deployment-artifact";
import { inspectAppGroupNetworkTopology } from "./app-group-networking";
import {
  appGroupNetworkName,
  legacyAppGroupIngressNetworkName,
} from "./traefik-routing";
import { StackRuntimeService } from "./stack-runtime.service";

type ApplyResult = {
  command: string;
  stackName: string;
  exitCode: number;
  stdout: string;
  stderr: string;
};

type CommandResult = {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
};

@Injectable()
export class StackApplyService {
  constructor(
    private readonly config: ConfigService,
    private readonly runtime: StackRuntimeService,
  ) {}

  async applyStack(params: {
    stackName: string;
    renderedStack: string;
    artifactSha256: string;
    appGroupId: string;
    dockerConfigPath?: string;
    beforeMutation?: () => Promise<void>;
  }): Promise<ApplyResult> {
    if (
      !deploymentArtifactMatches(params.renderedStack, params.artifactSha256)
    ) {
      return {
        command: "verify deployment artifact sha256",
        stackName: params.stackName,
        exitCode: 2,
        stdout: "",
        stderr:
          "Rendered deployment artifact SHA-256 does not match persisted digest",
      };
    }

    const appGroupNetwork = appGroupNetworkName(params.appGroupId);
    const legacyIngressNetwork = legacyAppGroupIngressNetworkName(
      params.appGroupId,
    );
    let topology;
    try {
      topology = inspectAppGroupNetworkTopology(
        params.renderedStack,
        appGroupNetwork,
        legacyIngressNetwork,
      );
    } catch (error) {
      return {
        command: "parse rendered stack network topology",
        stackName: params.stackName,
        exitCode: 2,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }

    let tenantNetworks: Array<{
      id: string;
      tenantId: string;
      overlayCidr: string;
      swarmNetworkName: string;
    }>;
    try {
      tenantNetworks = this.tenantNetworksFromArtifact(params.renderedStack);
    } catch (error) {
      return {
        command: "parse rendered stack tenant networks",
        stackName: params.stackName,
        exitCode: 2,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }

    for (const network of tenantNetworks) {
      await params.beforeMutation?.();
      const result = await this.runtime.reconcileTenantNetwork({
        networkName: network.swarmNetworkName,
        subnet: network.overlayCidr,
        networkId: network.id,
        tenantId: network.tenantId,
      }, ...(params.beforeMutation ? [params.beforeMutation] : []));
      if (!result.success) {
        return {
          command: `prepare tenant network ${network.swarmNetworkName}`,
          stackName: params.stackName,
          exitCode: 1,
          stdout: "",
          stderr:
            "error" in result && typeof result.error === "string"
              ? result.error
              : "Failed to prepare tenant network",
        };
      }
    }

    await params.beforeMutation?.();
    const prepared =
      topology.mode === "single"
        ? await this.runtime.reconcileAppGroupNetwork({
            networkName: appGroupNetwork,
            traefikRequired: topology.traefikRequired,
          }, ...(params.beforeMutation ? [params.beforeMutation] : []))
        : await this.runtime.reconcileLegacyIngressNetwork({
            networkName: legacyIngressNetwork,
            required: topology.traefikRequired,
          }, ...(params.beforeMutation ? [params.beforeMutation] : []));
    if (!prepared.success) {
      return {
        command: `prepare ${topology.mode} App Group network`,
        stackName: params.stackName,
        exitCode: 1,
        stdout: "",
        stderr:
          "error" in prepared && typeof prepared.error === "string"
            ? prepared.error
            : "Failed to prepare App Group network topology",
      };
    }

    const dockerContext = this.config.get<string>("DOCKER_CONTEXT");
    const args = [
      ...(dockerContext ? ["--context", dockerContext] : []),
      "stack",
      "deploy",
      "--detach=true",
      "--with-registry-auth",
      // Rollouts reject unexpected services. Prune services deleted from
      // the desired stack during normal deploy AND rollback convergence.
      "--prune",
      "-c",
      "-",
      params.stackName,
    ];
    // Every deployment gets a private Docker credential store. Direct
    // callers with no registry also get an empty store, never worker-global auth.
    const ownedConfigPath = params.dockerConfigPath
      ? null
      : await mkdtemp(join(tmpdir(), "resourceportal-docker-deploy-"));
    try {
      if (ownedConfigPath) {
        await chmod(ownedConfigPath, 0o700);
        await copyDockerContextWithoutRegistryCredentials(
          ownedConfigPath,
          this.config.get<string>("DOCKER_CONTEXT"),
        );
      }
      await params.beforeMutation?.();
      const result = await this.run(
        "docker",
        args,
        params.renderedStack,
        params.dockerConfigPath ?? ownedConfigPath!,
      );
      if (result.exitCode === 0 && topology.mode === "single") {
        await params.beforeMutation?.();
        await this.runtime
          .reconcileLegacyIngressNetwork({
            networkName: legacyIngressNetwork,
            required: false,
          }, ...(params.beforeMutation ? [params.beforeMutation] : []))
          .catch((error: unknown) => {
            if (params.beforeMutation) throw error;
          });
      }
      return { ...result, stackName: params.stackName };
    } finally {
      if (ownedConfigPath) await rm(ownedConfigPath, { recursive: true, force: true });
    }
  }

  private tenantNetworksFromArtifact(renderedStack: string) {
    const parsed = parse(renderedStack) as
      | {
          "x-resourceportal-networks"?: unknown;
        }
      | null;
    const raw = parsed?.["x-resourceportal-networks"];
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new Error("x-resourceportal-networks must be an array");
    }
    return raw.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Invalid ResourcePortal network metadata");
      }
      const value = item as Record<string, unknown>;
      for (const key of ["id", "tenantId", "overlayCidr", "swarmNetworkName"]) {
        if (typeof value[key] !== "string" || !String(value[key]).trim()) {
          throw new Error(`Invalid ResourcePortal network metadata field ${key}`);
        }
      }
      return {
        id: String(value.id),
        tenantId: String(value.tenantId),
        overlayCidr: String(value.overlayCidr),
        swarmNetworkName: String(value.swarmNetworkName),
      };
    });
  }

  private run(
    command: string,
    args: string[],
    stdin?: string,
    dockerConfigPath?: string,
  ): Promise<CommandResult> {
    const timeoutMs = this.config.get<number>(
      "DOCKER_APPLY_TIMEOUT_MS",
      120000,
    );
    return new Promise((resolve) => {
      const child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, DOCKER_CONFIG: dockerConfigPath },
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const renderedCommand = `${command} ${args.join(" ")}`;
      let settled = false;
      const finish = (result: CommandResult) => {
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
          command: renderedCommand,
          exitCode: signal ? 124 : (code ?? 1),
          stdout: this.decode(stdout),
          stderr: signal
            ? `${renderedCommand} terminated by ${signal}`
            : this.decode(stderr),
        });
      };
      const timeout = setTimeout(() => {
        if (settled) return;
        child.kill("SIGKILL");
        finish({
          command: renderedCommand,
          exitCode: 124,
          stdout: this.decode(stdout),
          stderr: `${renderedCommand} timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => {
        finish({
          command: renderedCommand,
          exitCode: 127,
          stdout: this.decode(stdout),
          stderr: error.message,
        });
      });
      child.on("exit", finishFromExit);
      child.on("close", finishFromExit);
      child.stdin.end(stdin);
    });
  }

  private decode(chunks: Buffer[]) {
    return Buffer.concat(chunks).toString("utf8").trim();
  }
}
