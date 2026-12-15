import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DeploymentPhase, DeploymentStatus, Prisma } from "@prisma/client";
import { stringify } from "yaml";
import { isDeepStrictEqual } from "node:util";
import { CapacityDeploymentAdmissionService } from "../capacity/capacity-deployment-admission.service";
import { PrismaService } from "../prisma/prisma.service";
import { isDomainPublishable } from "../domains/domain-publication";
import { mapAppGroupDeployment } from "../app-groups/app-groups.view";
import { getDockerImageHost } from "../registries/docker-image";
import { EncryptionService } from "../security/encryption.service";
import { SecretStorageService } from "../security/secret-storage.service";
import {
  hasProtectedSensitiveEnvironment,
  revealSensitiveEnvironment,
  revealSensitiveValue,
} from "../security/sensitive-environment";
import { AdvanceDeploymentDto } from "./dto/advance-deployment.dto";
import { FailDeploymentDto } from "./dto/fail-deployment.dto";
import { HeartbeatDeploymentDto } from "./dto/heartbeat-deployment.dto";
import {
  deploymentArtifactMatches,
  deploymentArtifactSha256,
} from "./deployment-artifact";
import { StackApplyService } from "./stack-apply.service";
import { assertExecutionLeaseCurrent, databaseClock, finalizeDeploymentMirror, isDeploymentPersistenceContention, lockDeploymentExecution } from "./deployment-execution-lease";
import { StackConfigProvisionerService } from "./stack-config-provisioner.service";
import { StackRegistryAuthService, type RegistryLogin } from "./stack-registry-auth.service";
import { StackRolloutService } from "./stack-rollout.service";
import { RuntimeDriftReconcilerService } from "./runtime-drift-reconciler.service";
import { certificateCoversHostname, TraefikCertificateObserverService } from "./traefik-certificate-observer.service";
import { StackSecretProvisionerService } from "./stack-secret-provisioner.service";
import {
  renderRuntimeVolumeMount,
  storagePlacementConstraints,
} from "./stack-storage";
import { DEFAULT_VOLUME_RUNTIME_ROOT } from "../storage-backends/storage-paths";
import { appGroupNetworkName, renderTraefikLabels } from "./traefik-routing";
import { StackVolumeProvisionerService } from "./stack-volume-provisioner.service";
import { reconcileGpuPrimary } from "../platform-infrastructure/nvidia-gpu-allocation.service";
import {
  networkAttachmentAlias,
  networkComposeAlias,
} from "../networking/network-runtime-names";

const DEFAULT_LEASE_SECONDS = 300;

const ALLOWED_PHASE_TRANSITIONS: Record<DeploymentPhase, DeploymentPhase[]> = {
  Validating: [DeploymentPhase.PreparingArtifacts],
  PreparingArtifacts: [DeploymentPhase.GeneratingStack],
  GeneratingStack: [DeploymentPhase.ApplyingStack],
  ApplyingStack: [DeploymentPhase.WaitingForRollout],
  WaitingForRollout: [DeploymentPhase.Cleanup, DeploymentPhase.Completed],
  RollingBack: [DeploymentPhase.Cleanup],
  Cleanup: [DeploymentPhase.Completed],
  Completed: [],
};

type StackConfigSnapshot = {
  appGroup: {
    id: string;
    tenantId: string;
    name: string;
    runtimeState: string;
    runtimeDraftRevision: number;
  };
  note?: string;
  singleApps: StackConfigSingleApp[];
};

type StackConfigSingleApp = {
  id: string;
  name: string;
  image: string;
  registryId: string | null;
  desiredReplicas: number;
  runtimeState: string;
  resources: {
    cpu: string;
    memoryBytes: string;
    gpu: number;
    gpuUuid?: string | null;
    gpuNodeId?: string | null;
  };
  environment: Record<string, string>;
  variables: Array<{
    id: string;
    variableId: string;
    variableName: string;
    targetName: string;
    value: string;
  }>;
  secrets: Array<{
    id: string;
    attachmentId?: string;
    sourceType?: "AppGroup" | "LegacySingleApp";
    targetName?: string;
    name?: string;
    valueVersion: number;
    dockerSecretName?: string;
  }>;
  configs: Array<{
    id: string;
    configId: string;
    configName: string;
    contentVersion: number;
    targetPath: string;
    content: string;
    dockerConfigName?: string;
  }>;
  healthCheck: unknown;
  entrypoint: string | null;
  command: string[];
  workingDir: string | null;
  user: string | null;
  readOnlyRootFilesystem: boolean;
  stopGracePeriodSeconds: number;
  restartPolicy: Record<string, unknown>;
  updatePolicy: Record<string, unknown>;
  networkAttachments?: Array<{
    id: string;
    address: string;
    network: {
      id: string;
      name: string;
      cidr: string;
      overlayCidr: string;
      swarmNetworkName: string;
    };
  }>;
  httpEndpoints: Array<{
    id: string;
    name: string;
    containerPort: number;
    protocolMode: string;
    domains: Array<{
      id: string;
      hostname: string;
      tlsEnabled: boolean;
      dnsStatus: string;
      certificateStatus: string;
    }>;
  }>;
  volumes: Array<{
    id: string;
    volumeId: string;
    volumeName: string;
    storagePath: string;
    dockerVolumeName?: string;
    mountPath: string;
    mode: "ReadOnly" | "ReadWrite";
  }>;
};

function escapeComposeInterpolation(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replaceAll("$", () => "$$");
  }
  if (Array.isArray(value)) {
    return value.map((item) => escapeComposeInterpolation(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        escapeComposeInterpolation(item),
      ]),
    );
  }
  return value;
}

@Injectable()
export class DeploymentExecutionService {
  private readonly logger = new Logger(DeploymentExecutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly capacityAdmission: CapacityDeploymentAdmissionService,
    private readonly stackApplyService: StackApplyService,
    private readonly stackConfigProvisioner: StackConfigProvisionerService,
    private readonly stackRegistryAuth: StackRegistryAuthService,
    private readonly stackRolloutService: StackRolloutService,
    private readonly stackSecretProvisioner: StackSecretProvisionerService,
    private readonly stackVolumeProvisioner: StackVolumeProvisionerService,
    private readonly encryption: EncryptionService,
    private readonly secretStorage: SecretStorageService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly runtimeDrift?: RuntimeDriftReconcilerService,
    @Optional() private readonly certificateObserver?: TraefikCertificateObserverService,
  ) {}

  async heartbeatDeployment(deploymentId: string, dto: HeartbeatDeploymentDto) {
    return this.prisma.$transaction(async tx => {
      const lease = await lockDeploymentExecution(tx, deploymentId, dto.workerId);
      const now = await databaseClock(tx);
      await assertExecutionLeaseCurrent(tx, lease);
      const expiry = new Date(now.getTime() + Math.max(15, dto.leaseSeconds ?? DEFAULT_LEASE_SECONDS) * 1000);
      await tx.operation.update({
        where: { id: deploymentId, leaseOwner: dto.workerId, status: "Running" },
        data: { heartbeatAt: now, leaseExpiresAt: expiry },
      });
      const updated = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: dto.workerId },
        data: { heartbeatAt: now, leaseExpiresAt: expiry },
      });
      await assertExecutionLeaseCurrent(tx, lease);
      return mapAppGroupDeployment(updated);
    });
  }

  async advanceDeployment(deploymentId: string, dto: AdvanceDeploymentDto) {
    const deployment = await this.findWorkerDeploymentOrThrow(
      deploymentId,
      dto.workerId,
    );

    this.assertDeploymentIsActive(deployment.status);
    this.assertPhaseTransition(deployment.phase, dto.phase);

    if (dto.phase === DeploymentPhase.PreparingArtifacts) {
      const validation = await this.validateDeploymentSnapshot(deployment);

      if (!validation.success) {
        return this.failDeploymentWithPhase(deployment.id, dto.workerId, {
          phase: DeploymentPhase.Validating,
          errorCode: validation.errorCode,
          errorMessage: validation.message,
        });
      }

      const snapshot = this.parseStackConfig(deployment.stackConfig);
      const admission = await this.capacityAdmission.admitAndAdvance(
        deployment,
        snapshot,
        dto.message,
      );

      if (!admission.success) {
        return this.failDeploymentWithPhase(deployment.id, dto.workerId, {
          phase: DeploymentPhase.Validating,
          errorCode: admission.errorCode,
          errorMessage: admission.message,
        });
      }

      return this.provisionArtifacts(admission.deployment.id, dto.workerId);
    }

    const completed = dto.phase === DeploymentPhase.Completed;
    const renderedCandidate =
      dto.phase === DeploymentPhase.GeneratingStack
        ? this.renderStack(deployment.stackConfig)
        : undefined;
    const persistRenderedStack = !hasProtectedSensitiveEnvironment(
      deployment.stackConfig,
    );
    const renderedStack = persistRenderedStack ? renderedCandidate : undefined;
    const renderedStackSha256 = renderedStack
      ? deploymentArtifactSha256(renderedStack)
      : undefined;
    let updated: Awaited<ReturnType<typeof this.persistPhaseTransition>>;
    try {
      updated = await this.persistPhaseTransition(deployment, dto, renderedStack, renderedStackSha256, completed);
    } catch (error) {
      if (isDeploymentPersistenceContention(error)) {
        throw Object.assign(
          new ConflictException("Deployment persistence contention; phase transition was not applied"),
          { code: "DeploymentPersistenceContention", retryable: true },
        );
      }
      throw error;
    }

    if (dto.phase === DeploymentPhase.ApplyingStack) {
      return this.applyRenderedStack(updated.id, dto.workerId);
    }

    if (dto.phase === DeploymentPhase.WaitingForRollout) {
      return this.waitForRollout(updated.id, dto.workerId);
    }

    return mapAppGroupDeployment(updated);
  }

  private persistPhaseTransition(
    deployment: Awaited<ReturnType<DeploymentExecutionService["findWorkerDeploymentOrThrow"]>>,
    dto: AdvanceDeploymentDto,
    renderedStack: string | undefined,
    renderedStackSha256: string | undefined,
    completed: boolean,
  ) {
    return this.prisma.$transaction(async (tx) => {
      // Bound row-lock waits below both the Prisma transaction deadline and the
      // execution lease, so contention is retryable instead of expiring the
      // interactive transaction mid-flight (P2028).
      await tx.$queryRaw`SELECT set_config('lock_timeout', '3000ms', true) IS NULL AS "set"`;
      const executionLease = await lockDeploymentExecution(tx, deployment.id, dto.workerId);
      const next = await tx.appGroupDeployment.update({
        where: { id: deployment.id, leaseOwner: dto.workerId, leaseExpiresAt: { gt: executionLease.now }, status: deployment.status, phase: deployment.phase },
        data: {
          phase: dto.phase,
          renderedStack,
          renderedStackSha256,
          renderedAt: renderedStack ? new Date() : undefined,
          status: completed
            ? DeploymentStatus.Succeeded
            : DeploymentStatus.Deploying,
          completedAt: completed ? new Date() : undefined,
          leaseOwner: completed ? null : undefined,
          leaseExpiresAt: completed ? null : undefined,
          heartbeatAt: completed ? null : new Date(),
        },
      });

      await this.createDeploymentEvent(tx, deployment.id, {
        phase: dto.phase,
        level: "Info",
        message: dto.message ?? `Deployment advanced to ${dto.phase}`,
      });

      if (completed) await finalizeDeploymentMirror(tx, executionLease, next);
      else await assertExecutionLeaseCurrent(tx, executionLease);
      return next;
    }, { timeout: 10_000, maxWait: 5_000 });
  }

  private async provisionArtifacts(deploymentId: string, workerId: string) {
    const deployment = await this.findWorkerDeploymentOrThrow(
      deploymentId,
      workerId,
    );
    return this.prisma.$transaction(async tx => {
      const key = "resourceportal:deployment-runtime:" + deployment.appGroupId;
      const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS "locked"`;
      if (!rows[0]?.locked) throw Object.assign(new ConflictException("Deployment runtime mutation is busy"), { code: "DeploymentRuntimeBusy", retryable: true });
      const guard = async () => {
        await tx.$queryRaw`SELECT 1`;
        await this.assertLiveExecutionLease(deploymentId, workerId);
      };
      await guard();
      return this.provisionArtifactsWithFence(deployment, workerId, guard);
    }, { timeout: 900_000 });
  }

  private async provisionArtifactsWithFence(
    deployment: Awaited<ReturnType<DeploymentExecutionService["findWorkerDeploymentOrThrow"]>>,
    workerId: string,
    guard: () => Promise<void>,
  ) {
    const deploymentId = deployment.id;
    const snapshot = this.parseStackConfig(deployment.stackConfig);

    await guard();
    const registryAuthResult = await this.provisionRegistryAuth(snapshot);

    if (!registryAuthResult.success) {
      return this.failProvisioning(
        deploymentId,
        workerId,
        "RegistryAuthFailed",
        registryAuthResult.message,
        registryAuthResult.details,
      );
    }

    const secretsResult = await this.provisionSecrets(snapshot, guard);

    if (!secretsResult.success) {
      return this.failProvisioning(
        deploymentId,
        workerId,
        "SecretProvisioningFailed",
        secretsResult.message,
        secretsResult.details,
      );
    }

    const configsResult = await this.provisionConfigs(snapshot, guard);

    if (!configsResult.success) {
      return this.failProvisioning(
        deploymentId,
        workerId,
        "ConfigProvisioningFailed",
        configsResult.message,
        configsResult.details,
      );
    }

    const volumes = snapshot.singleApps.flatMap((singleApp) =>
      singleApp.volumes.map((volume) => ({
        dockerVolumeName: volume.dockerVolumeName ?? volume.storagePath,
        storagePath: volume.storagePath,
      })),
    );

    await guard();
    if (volumes.length === 0) {
      return this.recordProvisioningSuccess(
        deploymentId,
        workerId,
        [
          registryAuthResult.message,
          registryAuthResult.details,
          secretsResult.message,
          secretsResult.details,
          configsResult.message,
          configsResult.details,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    const result = await this.stackVolumeProvisioner.provisionVolumes(volumes, guard);

    if (!result.success) {
      return this.failProvisioning(
        deploymentId,
        workerId,
        "VolumeProvisioningFailed",
        result.message,
        result.details,
      );
    }

    await guard();
    return this.recordProvisioningSuccess(
      deploymentId,
        workerId,
      [
        secretsResult.message,
        secretsResult.details,
        registryAuthResult.message,
        registryAuthResult.details,
        result.message,
        result.details,
        configsResult.message,
        configsResult.details,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  private async resolveRegistryLogins(snapshot: StackConfigSnapshot): Promise<
    | { success: true; loginTargets: RegistryLogin[] }
    | { success: false; message: string; details: string }
  > {
    const registryIds = Array.from(
      new Set(
        snapshot.singleApps
          .map((singleApp) => singleApp.registryId)
          .filter((registryId): registryId is string => registryId !== null),
      ),
    );

    if (registryIds.length === 0) {
      return {
        success: true,
        loginTargets: [],
      };
    }

    const registries = await this.prisma.registry.findMany({
      where: {
        id: { in: registryIds },
        tenantId: snapshot.appGroup.tenantId,
      },
      select: {
        id: true,
        host: true,
        authType: true,
        username: true,
        credentialData: true,
      },
    });
    const registriesById = new Map(
      registries.map((registry) => [registry.id, registry]),
    );
    const loginTargets: RegistryLogin[] = [];

    for (const registryId of registryIds) {
      const registry = registriesById.get(registryId);

      if (!registry) {
        return {
          success: false,
          message: `Registry ${registryId} is missing`,
          details: `Registry ${registryId} was not found for tenant ${snapshot.appGroup.tenantId}`,
        };
      }

      loginTargets.push({
        host: registry.host,
        authType: registry.authType,
        username: registry.username,
        credential: this.registryCredential(registry.credentialData),
      });
    }

    return { success: true, loginTargets };
  }

  private async provisionRegistryAuth(snapshot: StackConfigSnapshot) {
    const resolved = await this.resolveRegistryLogins(snapshot);
    if (!resolved.success) return resolved;
    // Preflight credentials without persisting them to the shared worker.
    return this.stackRegistryAuth.login(resolved.loginTargets);
  }

  /** Restore or rollback an immutable deployment with the tenant's scoped
   * registry credentials. Never read worker-global Docker auth.
   */
  async applyDeploymentArtifactWithRegistryAuth(
    stackConfig: string | null,
    params: {
      stackName: string;
      renderedStack: string;
      artifactSha256: string;
      appGroupId: string;
      beforeApply?: () => Promise<void>;
    },
  ) {
    return this.applyWithScopedRegistryAuth(
      this.parseStackConfig(stackConfig),
      params,
    );
  }

  /**
   * Immutable historical artifacts can be replayed by both automatic rollback
   * and worker recovery. Verify current exclusive ownership immediately before
   * every GPU-backed stack apply, not only at initial deployment admission.
   * The release path refuses to run while a deployment/rollback is active.
   */
  async verifyRollbackArtifactOwnership(stackConfig: string | null, appGroupId: string, tx: Prisma.TransactionClient) {
    return this.verifyGpuArtifactOwnership(this.parseStackConfig(stackConfig), appGroupId, tx);
  }

  private async verifyGpuArtifactOwnership(
    snapshot: StackConfigSnapshot,
    appGroupId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    if (!Array.isArray(snapshot.singleApps)) return false;
    const gpuApps: StackConfigSingleApp[] = [];
    for (const app of snapshot.singleApps) {
      if (!app || typeof app !== "object") return false;
      const gpu = app.resources?.gpu;
      if (gpu === undefined || gpu === 0) continue;
      if (gpu !== 1 ||
          typeof app.id !== "string" || !app.id ||
          !/^GPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(app.resources.gpuUuid ?? "") ||
          !/^[a-z0-9]{20,64}$/.test(app.resources.gpuNodeId ?? "") ||
          app.desiredReplicas !== 1) return false;
      gpuApps.push(app);
    }
    if (gpuApps.length === 0) return true;
    if (snapshot.appGroup?.id !== appGroupId) {
      return false;
    }
    const gpuUuids = [...new Set(gpuApps.map((app) => app.resources.gpuUuid!))];
    try {
      const devices = await client.gpuDevice.findMany({
        where: { uuid: { in: gpuUuids } },
        select: {
          uuid: true, allocatedSingleAppId: true, allocationState: true,
          observedState: true, lastObservedAt: true,
          allocations: { select: { singleAppId: true } },
          remoteLocation: {
            select: {
              swarmNodeId: true, status: true, availability: true,
              gpuCount: true, lastSeenAt: true,
            },
          },
        },
      });
      if (devices.length !== gpuUuids.length) return false;
      return gpuApps.every((app) => {
        const device = devices.find((row) => row.uuid === app.resources.gpuUuid);
        return !!device &&
          device.allocations.some((claim) => claim.singleAppId === app.id) &&
          device.allocationState === "Allocated" &&
          device.observedState === "Available" &&
          !!device.lastObservedAt && Date.now() - device.lastObservedAt.getTime() <= 120_000 &&
          !!device.remoteLocation &&
          device.remoteLocation.swarmNodeId === app.resources.gpuNodeId &&
          device.remoteLocation.status === "Ready" &&
          device.remoteLocation.availability === "Active" &&
          device.remoteLocation.gpuCount >= 1 &&
          !!device.remoteLocation.lastSeenAt &&
          Date.now() - device.remoteLocation.lastSeenAt.getTime() <= 120_000;
      });
    } catch {
      // Missing data or transient infrastructure errors are never ownership proof.
      return false;
    }
  }

  private async applyWithScopedRegistryAuth(
    snapshot: StackConfigSnapshot,
    params: {
      stackName: string;
      renderedStack: string;
      artifactSha256: string;
      appGroupId: string;
      beforeApply?: () => Promise<void>;
    },
  ) {
    if (!await this.verifyGpuArtifactOwnership(snapshot, params.appGroupId)) {
      return {
        command: "verify GPU allocation claim",
        stackName: params.stackName,
        exitCode: 1,
        stdout: "",
        stderr: "GpuRollbackOwnershipNotVerified",
      };
    }
    const resolved = await this.resolveRegistryLogins(snapshot);
    if (!resolved.success) {
      return {
        command: "resolve tenant registry credentials",
        stackName: params.stackName,
        exitCode: 1,
        stdout: "",
        stderr: resolved.details,
      };
    }
    const { auth, result } = await this.stackRegistryAuth.withScopedLogin(
      resolved.loginTargets,
      async (dockerConfigPath) => {
        const { beforeApply, ...applyParams } = params;
        if (!beforeApply) return this.stackApplyService.applyStack({ ...applyParams, dockerConfigPath });
        // Share the per-group fence with inspection-only orphan recovery. Do
        // not wait on another in-flight apply or hold Operation rows during I/O.
        return this.prisma.$transaction(async tx => {
          const key = "resourceportal:deployment-runtime:" + params.appGroupId;
          const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS "locked"`;
          if (!rows[0]?.locked) throw Object.assign(new ConflictException("Deployment runtime mutation is busy"), { code: "DeploymentRuntimeBusy", retryable: true });
          const guard = async () => {
            // Confirm the transaction has not expired/disconnected before any
            // new Docker mutation. The lease is checked again after auth.
            await tx.$queryRaw`SELECT 1`;
            await beforeApply();
          };
          await guard();
          return this.stackApplyService.applyStack({ ...applyParams, dockerConfigPath, beforeMutation: guard });
        }, { timeout: 900_000 });
      },
    );
    if (!auth.success || !result) {
      return {
        command: "authenticate tenant registry",
        stackName: params.stackName,
        exitCode: 1,
        stdout: "",
        stderr: auth.details || auth.message,
      };
    }
    return result;
  }

  private async provisionSecrets(snapshot: StackConfigSnapshot, guard: () => Promise<void>) {
    const snapshotSecrets = snapshot.singleApps.flatMap((singleApp) =>
      singleApp.secrets.map((secret) => ({
        ...secret,
        dockerSecretName: this.secretName(secret.id, secret.valueVersion),
      })),
    );

    if (snapshotSecrets.length === 0) {
      return {
        success: true,
        message: "Provisioned 0 secret(s)",
        details: "",
      };
    }

    const appGroupSecretIds = snapshotSecrets
      .filter((secret) => secret.sourceType === "AppGroup")
      .map((secret) => secret.id);
    const legacySecretIds = snapshotSecrets
      .filter((secret) => secret.sourceType !== "AppGroup")
      .map((secret) => secret.id);
    const [appGroupSecrets, legacySecrets] = await Promise.all([
      this.prisma.secret.findMany({
        where: { id: { in: appGroupSecretIds } },
        select: {
          id: true,
          storagePath: true,
          valueCiphertext: true,
          keyVersion: true,
          valueVersion: true,
        },
      }),
      this.prisma.singleAppSecret.findMany({
        where: { id: { in: legacySecretIds } },
        select: { id: true, valueCiphertext: true, valueVersion: true },
      }),
    ]);
    const appGroupSecretsById = new Map(
      appGroupSecrets.map((secret) => [secret.id, secret]),
    );
    const legacySecretsById = new Map(
      legacySecrets.map((secret) => [secret.id, secret]),
    );
    const resolvedSecrets = [];

    for (const snapshotSecret of snapshotSecrets) {
      const displayName =
        snapshotSecret.targetName ?? snapshotSecret.name ?? snapshotSecret.id;

      if (snapshotSecret.sourceType === "AppGroup") {
        const databaseSecret = appGroupSecretsById.get(snapshotSecret.id);

        if (!databaseSecret) {
          return {
            success: false,
            message: `Secret ${displayName} is missing`,
            details: `Secret ${snapshotSecret.id} was not found`,
          };
        }

        if (databaseSecret.valueVersion !== snapshotSecret.valueVersion) {
          return {
            success: false,
            message: `Secret ${displayName} version mismatch`,
            details: `Expected version ${snapshotSecret.valueVersion}, found ${databaseSecret.valueVersion}`,
          };
        }

        try {
          const value = await this.resolveAppGroupSecretPayload(databaseSecret, guard);
          resolvedSecrets.push({
            dockerSecretName: snapshotSecret.dockerSecretName,
            value,
          });
        } catch {
          return {
            success: false,
            message: `Secret ${displayName} payload is unavailable`,
            details: `Encrypted payload for Secret ${snapshotSecret.id} could not be read`,
          };
        }
        continue;
      }

      const databaseSecret = legacySecretsById.get(snapshotSecret.id);

      if (!databaseSecret) {
        return {
          success: false,
          message: `Secret ${displayName} is missing`,
          details: `SingleAppSecret ${snapshotSecret.id} was not found`,
        };
      }

      if (databaseSecret.valueVersion !== snapshotSecret.valueVersion) {
        return {
          success: false,
          message: `Secret ${displayName} version mismatch`,
          details: `Expected version ${snapshotSecret.valueVersion}, found ${databaseSecret.valueVersion}`,
        };
      }

      resolvedSecrets.push({
        dockerSecretName: snapshotSecret.dockerSecretName,
        value: this.encryption.decrypt(databaseSecret.valueCiphertext),
      });
    }

    return this.stackSecretProvisioner.provisionSecrets(resolvedSecrets, guard);
  }

  private async resolveAppGroupSecretPayload(secret: {
    id: string;
    storagePath: string | null;
    valueCiphertext: string | null;
    keyVersion: number;
    valueVersion: number;
  }, guard: () => Promise<void>) {
    if (secret.valueCiphertext) {
      if (secret.keyVersion !== 1) {
        throw new Error(`Unsupported Secret key version ${secret.keyVersion}`);
      }
      return this.secretStorage.open(secret.valueCiphertext);
    }

    if (!secret.storagePath) {
      throw new Error(
        "Secret has neither database payload nor legacy storage path",
      );
    }

    // v0.1.x -> v0.2.0 compatibility: consume the old encrypted file once,
    // then persist the encrypted envelope in PostgreSQL. The legacy file may
    // remain on disk; it is no longer a source of truth after this commit.
    const plaintext = await this.secretStorage.readLegacy(secret.storagePath);
    const valueCiphertext = this.secretStorage.seal(plaintext);
    await guard();
    await this.prisma.secret.updateMany({
      where: {
        id: secret.id,
        valueVersion: secret.valueVersion,
        valueCiphertext: null,
      },
      data: {
        valueCiphertext,
        keyVersion: 1,
      },
    });
    return plaintext;
  }

  private provisionConfigs(snapshot: StackConfigSnapshot, guard: () => Promise<void>) {
    const configs = snapshot.singleApps.flatMap((singleApp) =>
      singleApp.configs.map((config) => ({
        dockerConfigName:
          config.dockerConfigName ??
          this.configName(config.configId, config.contentVersion),
        content: config.content,
      })),
    );

    if (configs.length === 0) {
      return {
        success: true,
        message: "Provisioned 0 config(s)",
        details: "",
      };
    }

    return this.stackConfigProvisioner.provisionConfigs(configs, guard);
  }

  private registryCredential(credentialData: Prisma.JsonValue) {
    if (
      credentialData &&
      typeof credentialData === "object" &&
      !Array.isArray(credentialData) &&
      "valueCiphertext" in credentialData &&
      typeof credentialData.valueCiphertext === "string"
    ) {
      return this.encryption.decrypt(credentialData.valueCiphertext);
    }

    return null;
  }

  private async failProvisioning(
    deploymentId: string,
    workerId: string,
    errorCode: string,
    message: string,
    details: string,
  ) {
    const failed = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, workerId);
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: workerId, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.Deploying },
        data: {
          status: DeploymentStatus.Failed,
          errorCode,
          errorMessage: this.truncate(details || message, 2000),
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: DeploymentPhase.PreparingArtifacts,
        level: "Error",
        message: this.truncate(`${message}\n${details}`, 2000),
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(failed);
  }

  private async recordProvisioningSuccess(
    deploymentId: string,
    workerId: string,
    message: string,
  ) {
    const provisioned = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, workerId);
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: workerId, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.Deploying },
        data: {
          heartbeatAt: new Date(),
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: DeploymentPhase.PreparingArtifacts,
        level: "Info",
        message: this.truncate(
          message || "Provisioned deployment artifacts",
          2000,
        ),
      });

      await assertExecutionLeaseCurrent(tx, executionLease);
      return next;
    });

    return mapAppGroupDeployment(provisioned);
  }

  async failDeployment(deploymentId: string, dto: FailDeploymentDto) {
    const deployment = await this.findWorkerDeploymentOrThrow(
      deploymentId,
      dto.workerId,
    );

    this.assertDeploymentIsActive(deployment.status);

    const updated = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, dto.workerId);
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: dto.workerId, leaseExpiresAt: { gt: executionLease.now }, status: deployment.status, phase: deployment.phase },
        data: {
          status: DeploymentStatus.Failed,
          errorCode: dto.errorCode,
          errorMessage: dto.errorMessage,
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: deployment.phase,
        level: "Error",
        message: dto.errorMessage ?? dto.errorCode,
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(updated);
  }

  async assertLiveExecutionLease(deploymentId: string, owner: string) {
    await this.prisma.$transaction(async tx => {
      await lockDeploymentExecution(tx, deploymentId, owner);
    });
  }

  private async findWorkerDeploymentOrThrow(
    deploymentId: string,
    workerId: string,
  ) {
    const deployment = await this.prisma.appGroupDeployment.findUnique({
      where: { id: deploymentId },
    });

    if (!deployment) {
      throw new NotFoundException("Deployment not found");
    }

    this.assertDeploymentIsActive(deployment.status);

    if (deployment.leaseOwner !== workerId || !deployment.leaseExpiresAt || deployment.leaseExpiresAt <= new Date()) {
      throw new ConflictException("Deployment is leased by another worker");
    }

    await this.assertLiveExecutionLease(deploymentId, workerId);
    return deployment;
  }

  private async validateDeploymentSnapshot(deployment: {
    appGroupId: string;
    stackConfig: string | null;
    rollbackTargetVersion: number | null;
  }) {
    const snapshot = this.parseStackConfig(deployment.stackConfig);
    const appGroup = await this.prisma.appGroup.findUnique({
      where: { id: deployment.appGroupId },
      include: {
        tenant: {
          include: { quota: true },
        },
      },
    });

    if (!appGroup) {
      return this.validationFailure("AppGroupMissing", "App Group not found");
    }

    const isRecoveryRollback =
      appGroup.status === "Error" && deployment.rollbackTargetVersion !== null;

    if (appGroup.status !== "Ready" && !isRecoveryRollback) {
      return this.validationFailure(
        "AppGroupNotReady",
        `App Group status is ${appGroup.status}`,
      );
    }

    if (appGroup.tenant.status !== "Active") {
      return this.validationFailure(
        "TenantNotActive",
        `Tenant status is ${appGroup.tenant.status}`,
      );
    }

    if (snapshot.singleApps.length === 0) {
      return this.validationFailure(
        "InvalidAppGroupConfiguration",
        "App Group has no deployable SingleApps",
      );
    }

    const invalidCpu = snapshot.singleApps.find((singleApp) => {
      const cpu = Number(singleApp.resources.cpu);
      return !Number.isFinite(cpu) || cpu < 0.01 || cpu > 128;
    });
    if (invalidCpu) {
      return this.validationFailure(
        "InvalidCpuAllocation",
        `SingleApp ${invalidCpu.name} must reserve between 0.01 and 128 CPUs`,
      );
    }

    const gpuAllocations = snapshot.singleApps.filter(
      (singleApp) => singleApp.resources.gpu > 0,
    );
    for (const app of gpuAllocations) {
      if (app.resources.gpu !== 1 ||
          !/^GPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(app.resources.gpuUuid ?? "") ||
          !/^[a-z0-9]{20,64}$/.test(app.resources.gpuNodeId ?? "") ||
          app.desiredReplicas !== 1 ||
          this.effectiveReplicas(snapshot, app) > 1) {
        return this.validationFailure("GpuNotAvailable",
          "GPU allocation requires one replica and a reserved device UUID for " + app.name);
      }
    }
    if (gpuAllocations.length) {
      const gpuUuids = [...new Set(gpuAllocations.map((app) => app.resources.gpuUuid!))];
      const devices = await this.prisma.gpuDevice.findMany({
        where: { uuid: { in: gpuUuids } },
        select: {
          uuid: true, allocatedSingleAppId: true, allocationState: true,
          observedState: true, lastObservedAt: true,
          allocations: { select: { singleAppId: true } },
          remoteLocation: {
            select: {
              swarmNodeId: true,
              status: true,
              availability: true,
              gpuCount: true,
              lastSeenAt: true,
            },
          },
        },
      });
      for (const app of gpuAllocations) {
        const device = devices.find((row) => row.uuid === app.resources.gpuUuid);
        if (!device ||
            !device.allocations.some((claim) => claim.singleAppId === app.id) ||
            device.allocationState !== "Allocated" ||
            device.observedState !== "Available" ||
            !device.lastObservedAt || Date.now() - device.lastObservedAt.getTime() > 120_000 ||
            !device.remoteLocation ||
            device.remoteLocation.swarmNodeId !== app.resources.gpuNodeId ||
            device.remoteLocation.status !== "Ready" ||
            device.remoteLocation.availability !== "Active" ||
            device.remoteLocation.gpuCount < 1 ||
            !device.remoteLocation.lastSeenAt ||
            Date.now() - device.remoteLocation.lastSeenAt.getTime() > 120_000) {
          return this.validationFailure("GpuNotAvailable",
            "GPU is not allocated and ready for SingleApp " + app.name);
        }
      }
    }

    const registryFailure = await this.validateRegistries(snapshot);
    if (registryFailure) {
      return registryFailure;
    }

    const mountFailure = this.validateMountPaths(snapshot);
    if (mountFailure) {
      return mountFailure;
    }

    const volumeFailure = await this.validateVolumes(snapshot);
    if (volumeFailure) {
      return volumeFailure;
    }

    const domainFailure = await this.validateDomains(snapshot);
    if (domainFailure && !(
      (domainFailure.errorCode === "DomainOwnershipNotVerified" ||
       domainFailure.errorCode === "DomainUnavailable") &&
      await this.isStoppedResourceOnlyUpdate(deployment, snapshot, appGroup)
    )) {
      return domainFailure;
    }

    const quotaFailure = this.validateQuota(snapshot, appGroup.tenant.quota);
    if (quotaFailure) {
      return quotaFailure;
    }

    return { success: true as const };
  }

  private async validateRegistries(snapshot: StackConfigSnapshot) {
    const registryIds = Array.from(
      new Set(
        snapshot.singleApps
          .map((singleApp) => singleApp.registryId)
          .filter((registryId): registryId is string => registryId !== null),
      ),
    );

    if (registryIds.length === 0) {
      return null;
    }

    const registries = await this.prisma.registry.findMany({
      where: {
        id: { in: registryIds },
        tenantId: snapshot.appGroup.tenantId,
      },
      select: {
        id: true,
        host: true,
        validationStatus: true,
      },
    });
    const registriesById = new Map(
      registries.map((registry) => [registry.id, registry]),
    );

    for (const singleApp of snapshot.singleApps) {
      if (!singleApp.registryId) {
        continue;
      }

      const registry = registriesById.get(singleApp.registryId);

      if (!registry) {
        return this.validationFailure(
          "RegistryUnavailable",
          `Registry ${singleApp.registryId} was not found`,
        );
      }

      if (registry.validationStatus !== "Valid") {
        return this.validationFailure(
          "RegistryUnavailable",
          `Registry ${registry.host} validation status is ${registry.validationStatus}`,
        );
      }

      const imageHost = getDockerImageHost(singleApp.image);
      if (registry.host !== imageHost) {
        return this.validationFailure(
          "RegistryMismatch",
          `Registry ${registry.host} does not match image host ${imageHost}`,
        );
      }
    }

    return null;
  }

  private validateMountPaths(snapshot: StackConfigSnapshot) {
    for (const app of snapshot.singleApps) {
      const mounts = [
        ...app.volumes.map((v) => ({ path: v.mountPath, kind: "Volume" })),
        ...app.configs.map((c) => ({ path: c.targetPath, kind: "Config" })),
        ...app.secrets.map((s) => {
          // Docker Swarm short secret targets are filenames under /run/secrets.
          // An explicit absolute target is already a runtime path.
          const target = s.targetName ?? s.name ?? s.id;
          return {
            path: target.startsWith("/") ? target : `/run/secrets/${target}`,
            kind: "Secret",
          };
        }),
      ];
      for (let i = 0; i < mounts.length; i += 1) {
        const current = mounts[i];
        if (!current.path.startsWith("/") || current.path.includes("/../") || current.path.endsWith("/..")) {
          return this.validationFailure("InvalidMountPath", `Invalid mount target ${current.path} in ${app.name}`);
        }
        for (let j = i + 1; j < mounts.length; j += 1) {
          const other = mounts[j];
          const a = current.path.replace(/\/+$/, "") || "/";
          const b = other.path.replace(/\/+$/, "") || "/";
          if (a === b || a.startsWith(b + "/") || b.startsWith(a + "/")) {
            return this.validationFailure(
              "OverlappingMountPaths",
              `SingleApp ${app.name} has overlapping ${current.kind} ${current.path} and ${other.kind} ${other.path}. Separate file configuration from mounted persistent directories.`,
            );
          }
        }
      }
    }
    return null;
  }

  private async validateVolumes(snapshot: StackConfigSnapshot) {
    const volumeIds = Array.from(
      new Set(
        snapshot.singleApps.flatMap((singleApp) =>
          singleApp.volumes.map((volume) => volume.volumeId),
        ),
      ),
    );

    if (volumeIds.length === 0) {
      return null;
    }

    const volumes = await this.prisma.volume.findMany({
      where: {
        id: { in: volumeIds },
        tenantId: snapshot.appGroup.tenantId,
      },
      select: {
        id: true,
        name: true,
        status: true,
      },
    });
    const volumesById = new Map(volumes.map((volume) => [volume.id, volume]));

    for (const volumeId of volumeIds) {
      const volume = volumesById.get(volumeId);

      if (!volume) {
        return this.validationFailure(
          "VolumeUnavailable",
          `Volume ${volumeId} was not found`,
        );
      }

      if (volume.status !== "Ready") {
        return this.validationFailure(
          "VolumeUnavailable",
          `Volume ${volume.name} status is ${volume.status}`,
        );
      }
    }

    return null;
  }

  /**
   * Stopped services publish no routes or tasks, so unchanged stale domains
   * must not prevent adjusting only their CPU/RAM reservations. Require the
   * last successful deployed snapshot to match in every other respect; all
   * initial/changed-domain/running/rollback deployments still verify domains.
   */
  private async isStoppedResourceOnlyUpdate(
    deployment: { appGroupId: string; rollbackTargetVersion: number | null },
    snapshot: StackConfigSnapshot,
    appGroup: {
      id: string;
      tenantId: string;
      runtimeState: string;
      currentDeploymentVersion: number | null;
    },
  ): Promise<boolean> {
    if (deployment.rollbackTargetVersion !== null ||
        appGroup.runtimeState !== "Stopped" ||
        snapshot.appGroup.runtimeState !== "Stopped" ||
        snapshot.appGroup.id !== appGroup.id ||
        snapshot.appGroup.tenantId !== appGroup.tenantId ||
        appGroup.currentDeploymentVersion === null) {
      return false;
    }

    const previous = await this.prisma.appGroupDeployment.findUnique({
      where: {
        appGroupId_version: {
          appGroupId: deployment.appGroupId,
          version: appGroup.currentDeploymentVersion,
        },
      },
      select: { status: true, stackConfig: true },
    });
    if (previous?.status !== "Succeeded" || !previous.stackConfig) return false;

    let original: StackConfigSnapshot;
    try {
      original = this.parseStackConfig(previous.stackConfig);
    } catch {
      return false;
    }
    if (original.appGroup?.runtimeState !== "Stopped" ||
        !Array.isArray(original.singleApps) ||
        original.singleApps.length !== snapshot.singleApps.length ||
        original.singleApps.some((app) => !app || !app.resources)) return false;

    const withoutCpuAndRam = (value: StackConfigSnapshot) => ({
      ...value,
      note: undefined,
      appGroup: { ...value.appGroup, runtimeDraftRevision: undefined },
      singleApps: value.singleApps.map((app) => ({
        ...app,
        resources: { ...app.resources, cpu: undefined, memoryBytes: undefined },
        // These are observed health values refreshed independently of user edits.
        // Retain the domain id, hostname, TLS setting, endpoint and everything else.
        httpEndpoints: app.httpEndpoints.map((endpoint) => ({
          ...endpoint,
          domains: endpoint.domains.map((domain) => ({
            ...domain,
            dnsStatus: undefined,
            certificateStatus: undefined,
          })),
        })),
      })),
    });

    // Fail closed for ANY additional edit (including domain, GPU, runtime,
    // secrets, registry, volumes, network or endpoint changes).
    return isDeepStrictEqual(withoutCpuAndRam(original), withoutCpuAndRam(snapshot)) &&
      snapshot.singleApps.some((app, index) =>
        app.resources.cpu !== original.singleApps[index].resources.cpu ||
        app.resources.memoryBytes !== original.singleApps[index].resources.memoryBytes);
  }

  private async validateDomains(snapshot: StackConfigSnapshot) {
    // Never rely on the old snapshot's DNS status alone. The root may have
    // been revoked/transferred after the deployment was originally created.
    const ids = [...new Set(snapshot.singleApps.flatMap((singleApp) =>
      singleApp.httpEndpoints.flatMap((endpoint) => endpoint.domains.map((domain) => domain.id))
    ))];
    if (ids.length === 0) return null;
    const currentDomains = await this.prisma.domain.findMany({
      where: { id: { in: ids }, tenantId: snapshot.appGroup.tenantId },
      include: { customRootDomain: true },
    });
    const byId = new Map(currentDomains.map((domain) => [domain.id, domain]));
    for (const id of ids) {
      const domain = byId.get(id);
      if (!domain || !isDomainPublishable(domain, snapshot.appGroup.tenantId)) {
        return this.validationFailure(
          "DomainOwnershipNotVerified",
          `Domain ${id} is not currently verified for the tenant`,
        );
      }
    }
    for (const singleApp of snapshot.singleApps) {
      for (const endpoint of singleApp.httpEndpoints) {
        if (endpoint.containerPort < 1 || endpoint.containerPort > 65535) {
          return this.validationFailure(
            "InvalidAppGroupConfiguration",
            `Endpoint ${endpoint.name} has invalid container port ${endpoint.containerPort}`,
          );
        }

        for (const domain of endpoint.domains) {
          if (byId.get(domain.id)?.hostname !== domain.hostname) {
            return this.validationFailure(
              "DomainOwnershipNotVerified",
              `Domain ${domain.id} hostname no longer matches its tenant record`,
            );
          }
          const current = byId.get(domain.id)!;
          if (current.dnsStatus !== "Valid") {
            return this.validationFailure(
              "DomainUnavailable",
              `Domain ${domain.hostname} DNS status is ${current.dnsStatus} (current record)`,
            );
          }

          // Snapshot TLS metadata is only historical. A previous observation
          // failure must not permanently prevent an otherwise safe redeploy.
          // Conversely, a later Error or expired certificate must not be
          // masked by an old Active snapshot.
          const expired = current.certificateExpiresAt !== null &&
            current.certificateExpiresAt !== undefined &&
            current.certificateExpiresAt.getTime() <= Date.now();
          const missingEvidence = current.certificateStatus === "Active" &&
            !current.certificateExpiresAt;
          if (domain.tlsEnabled && (
            domain.certificateStatus === "Error" ||
            current.certificateStatus === "Error" || expired || missingEvidence
          )) {
            if (!this.certificateObserver) {
              return this.validationFailure(
                "DomainUnavailable",
                `Domain ${domain.hostname}: managed ingress TLS verification unavailable`,
              );
            }
            let observed;
            try {
              observed = await this.certificateObserver.observe(domain.hostname);
            } catch {
              return this.validationFailure(
                "DomainUnavailable",
                `Domain ${domain.hostname}: managed ingress TLS observation failed; retry certificate diagnostics`,
              );
            }
            if (!certificateCoversHostname(observed.domains, domain.hostname) ||
                observed.expiresAt.getTime() <= Date.now()) {
              return this.validationFailure(
                "DomainUnavailable",
                `Domain ${domain.hostname}: managed ingress certificate invalid, expired or hostname mismatch`,
              );
            }
            // A successful authenticated managed-ingress handshake is
            // authoritative for this preflight; the regular worker reconciler
            // persists recovered metadata. Do not change workload state here.
          }
        }
      }
    }

    return null;
  }

  private validateQuota(
    snapshot: StackConfigSnapshot,
    quota: {
      cpu: Prisma.Decimal;
      cpuUnlimited: boolean | null;
      memoryBytes: bigint;
      gpu: number;
      storageBytes: bigint;
      maxSingleApps: number;
      maxVolumes: number;
    } | null,
  ) {
    if (!quota) {
      return null;
    }

    const requested = snapshot.singleApps.reduce(
      (acc, singleApp) => {
        const replicas = this.effectiveReplicas(snapshot, singleApp);

        return {
          cpu: acc.cpu + Number(singleApp.resources.cpu) * replicas,
          memoryBytes:
            acc.memoryBytes +
            Number(singleApp.resources.memoryBytes) * replicas,
          singleApps: acc.singleApps + 1,
        };
      },
      { cpu: 0, memoryBytes: 0, singleApps: 0 },
    );
    // A tenant may run several apps on the same physical GPU; count distinct
    // reserved devices instead of charging one quota unit per application.
    const requestedGpuDevices = new Set(
      snapshot.singleApps
        .filter((singleApp) => singleApp.resources.gpu > 0)
        .map((singleApp) => singleApp.resources.gpuUuid ?? `missing:${singleApp.id}`),
    ).size;
    const volumeIds = new Set(
      snapshot.singleApps.flatMap((singleApp) =>
        singleApp.volumes.map((volume) => volume.volumeId),
      ),
    );

    if (!quota.cpuUnlimited && requested.cpu > Number(quota.cpu)) {
      return this.validationFailure("QuotaExceeded", "CPU quota exceeded");
    }

    if (requested.memoryBytes > Number(quota.memoryBytes)) {
      return this.validationFailure("QuotaExceeded", "Memory quota exceeded");
    }

    if (requestedGpuDevices > quota.gpu) {
      return this.validationFailure("QuotaExceeded", "GPU quota exceeded");
    }

    if (requested.singleApps > quota.maxSingleApps) {
      return this.validationFailure(
        "QuotaExceeded",
        "SingleApp quota exceeded",
      );
    }

    if (volumeIds.size > quota.maxVolumes) {
      return this.validationFailure("QuotaExceeded", "Volume quota exceeded");
    }

    return null;
  }

  private validationFailure(errorCode: string, message: string) {
    return {
      success: false as const,
      errorCode,
      message,
    };
  }

  private async failDeploymentWithPhase(
    deploymentId: string,
    workerId: string,
    failure: {
      phase: DeploymentPhase;
      errorCode: string;
      errorMessage: string;
    },
  ) {
    const failed = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, workerId);
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: workerId, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.Deploying },
        data: {
          status: DeploymentStatus.Failed,
          errorCode: failure.errorCode,
          errorMessage: failure.errorMessage,
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: failure.phase,
        level: "Error",
        message: failure.errorMessage,
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(failed);
  }

  private assertDeploymentIsActive(status: DeploymentStatus) {
    if (status !== DeploymentStatus.Deploying) {
      throw new ConflictException(`Deployment is not active: ${status}`);
    }
  }

  private assertPhaseTransition(
    currentPhase: DeploymentPhase,
    nextPhase: DeploymentPhase,
  ) {
    const allowed = ALLOWED_PHASE_TRANSITIONS[currentPhase];

    if (!allowed.includes(nextPhase)) {
      throw new ConflictException(
        `Invalid deployment phase transition: ${currentPhase} -> ${nextPhase}`,
      );
    }
  }

  async ensureDeploymentArtifact(deploymentId: string, authority?: { deploymentId: string; owner: string }) {
    if (!authority) return this.materializeDeploymentArtifact(this.prisma, deploymentId);
    return this.prisma.$transaction(async tx => {
      const lease = await lockDeploymentExecution(tx, authority.deploymentId, authority.owner);
      const artifact = await this.materializeDeploymentArtifact(tx, deploymentId);
      await assertExecutionLeaseCurrent(tx, lease);
      return artifact;
    });
  }

  private async materializeDeploymentArtifact(client: Prisma.TransactionClient, deploymentId: string) {
    const current = await client.appGroupDeployment.findUnique({
      where: { id: deploymentId },
      select: {
        id: true,
        stackConfig: true,
        renderedStack: true,
        renderedStackSha256: true,
        renderedAt: true,
      },
    });
    if (!current) {
      throw new NotFoundException("Deployment was not found");
    }

    if (
      current.stackConfig &&
      hasProtectedSensitiveEnvironment(current.stackConfig)
    ) {
      if (current.renderedStack) {
        await client.appGroupDeployment.update({
          where: { id: deploymentId },
          data: {
            renderedStack: null,
            renderedStackSha256: null,
            renderedAt: null,
          },
        });
      }
      const renderedStack = this.renderStack(current.stackConfig);
      return { renderedStack, sha256: deploymentArtifactSha256(renderedStack) };
    }

    if (current.renderedStack) {
      const digest = deploymentArtifactSha256(current.renderedStack);
      if (
        current.renderedStackSha256 &&
        !deploymentArtifactMatches(
          current.renderedStack,
          current.renderedStackSha256,
        )
      ) {
        throw new ConflictException(
          "Persisted deployment artifact does not match its SHA-256 digest",
        );
      }

      if (!current.renderedStackSha256) {
        await client.appGroupDeployment.updateMany({
          where: {
            id: deploymentId,
            renderedStack: current.renderedStack,
            renderedStackSha256: null,
          },
          data: {
            renderedStackSha256: digest,
            renderedAt: current.renderedAt ?? new Date(),
          },
        });
      }

      const artifact = await client.appGroupDeployment.findUniqueOrThrow({
        where: { id: deploymentId },
        select: { renderedStack: true, renderedStackSha256: true },
      });
      if (
        !artifact.renderedStack ||
        !artifact.renderedStackSha256 ||
        !deploymentArtifactMatches(
          artifact.renderedStack,
          artifact.renderedStackSha256,
        )
      ) {
        throw new ConflictException(
          "Deployment artifact integrity could not be established",
        );
      }
      return {
        renderedStack: artifact.renderedStack,
        sha256: artifact.renderedStackSha256,
      };
    }

    if (!current.stackConfig) {
      throw new ConflictException(
        "Deployment has neither a rendered stack nor source stack config",
      );
    }

    // Supported v0.1.x deployments may predate persisted rendered artifacts.
    // Materialize exactly once, persist the bytes + digest, then every later
    // deploy/recovery/rollback reuses this immutable artifact.
    const renderedStack = this.renderStack(current.stackConfig);
    const sha256 = deploymentArtifactSha256(renderedStack);
    await client.appGroupDeployment.updateMany({
      where: { id: deploymentId, renderedStack: null },
      data: {
        renderedStack,
        renderedStackSha256: sha256,
        renderedAt: new Date(),
      },
    });

    const artifact = await client.appGroupDeployment.findUniqueOrThrow({
      where: { id: deploymentId },
      select: { renderedStack: true, renderedStackSha256: true },
    });
    if (
      !artifact.renderedStack ||
      !artifact.renderedStackSha256 ||
      !deploymentArtifactMatches(
        artifact.renderedStack,
        artifact.renderedStackSha256,
      )
    ) {
      throw new ConflictException(
        "Deployment artifact integrity could not be established",
      );
    }
    return {
      renderedStack: artifact.renderedStack,
      sha256: artifact.renderedStackSha256,
    };
  }

  private renderStack(stackConfig: string | null) {
    const snapshot = this.parseStackConfig(stackConfig);
    const stack = this.withoutUndefined({
      version: "3.9",
      services: Object.fromEntries(
        snapshot.singleApps.map((singleApp) => [
          this.serviceName(singleApp.name),
          this.renderService(snapshot, singleApp),
        ]),
      ),
      networks: this.renderNetworks(snapshot),
      "x-resourceportal-networks": this.renderNetworkMetadata(snapshot),
      secrets: this.renderSecrets(snapshot),
      configs: this.renderConfigs(snapshot),
    });

    return stringify(escapeComposeInterpolation(stack), { lineWidth: 0 });
  }

  private parseStackConfig(stackConfig: string | null) {
    if (!stackConfig) {
      throw new ConflictException("Deployment has no stack config");
    }

    return JSON.parse(stackConfig) as StackConfigSnapshot;
  }

  private async applyRenderedStack(deploymentId: string, workerId: string) {
    const deployment = await this.findWorkerDeploymentOrThrow(
      deploymentId,
      workerId,
    );

    const artifact = await this.ensureDeploymentArtifact(deployment.id, { deploymentId: deployment.id, owner: workerId });
    const stackName = this.stackName(deployment.appGroupId);
    const result = await this.applyWithScopedRegistryAuth(
      this.parseStackConfig(deployment.stackConfig), {
      stackName,
      renderedStack: artifact.renderedStack,
      artifactSha256: artifact.sha256,
      appGroupId: deployment.appGroupId,
      beforeApply: async () => { await this.assertLiveExecutionLease(deployment.id, workerId); },
    });

    if (result.exitCode !== 0) {
      const failed = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, workerId);
        const next = await tx.appGroupDeployment.update({
          where: { id: deploymentId, leaseOwner: workerId, leaseExpiresAt: { gt: executionLease.now }, status: deployment.status },
          data: {
            status: DeploymentStatus.Failed,
            errorCode: "DockerStackDeployFailed",
            errorMessage: this.truncate(
              result.stderr || result.stdout || `Exit code ${result.exitCode}`,
              2000,
            ),
            completedAt: new Date(),
            leaseOwner: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
          },
        });

        await this.createDeploymentEvent(tx, deploymentId, {
          phase: DeploymentPhase.ApplyingStack,
          level: "Error",
          message: this.truncate(
            `${result.command}\n${result.stderr || result.stdout}`,
            2000,
          ),
        });

        await finalizeDeploymentMirror(tx, executionLease, next);
        return next;
      });

      return mapAppGroupDeployment(failed);
    }

    const applied = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, workerId);
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: workerId, leaseExpiresAt: { gt: executionLease.now }, status: deployment.status },
        data: {
          heartbeatAt: new Date(),
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: DeploymentPhase.ApplyingStack,
        level: "Info",
        message: this.truncate(
          `${result.command}\n${result.stdout || "Docker stack deploy succeeded"}`,
          2000,
        ),
      });

      await assertExecutionLeaseCurrent(tx, executionLease);
      return next;
    });

    return mapAppGroupDeployment(applied);
  }

  private async waitForRollout(deploymentId: string, workerId: string) {
    const deployment = await this.findWorkerDeploymentOrThrow(
      deploymentId,
      workerId,
    );
    const snapshot = this.parseStackConfig(deployment.stackConfig);
    const stackName = this.stackName(deployment.appGroupId);
    const result = await this.stackRolloutService.waitForRollout({
      stackName,
      expectedServices: snapshot.singleApps.map((singleApp) => ({
        name: `${stackName}_${this.serviceName(singleApp.name)}`,
        desiredReplicas: this.effectiveReplicas(snapshot, singleApp),
      })),
      // Services with an explicit Docker application healthcheck must stay
      // converged across multiple polls before we call rollout successful.
      // This is opt-in; existing services without a healthcheck retain behavior.
      readinessStabilityChecks: snapshot.singleApps.some(
        (singleApp) => this.renderHealthCheck(singleApp.healthCheck) !== undefined,
      ) ? 3 : 1,
    });

    if (!result.success) {
      return this.rollbackAfterRuntimeFailure(
        deployment,
        snapshot,
        result.message,
        result.details,
      );
    }

    // Service reconciliation checks the service list, not whether old Docker
    // tasks have exited. Verify stopped GPU tasks on every known Swarm node
    // BEFORE freeing the physical reservation on successful rollout.
    const pendingGpu = await this.prisma.gpuDevice.findMany({
      where: {
        allocations: {
          some: { singleApp: { appGroupId: deployment.appGroupId, pendingDeletion: true } },
        },
      },
      select: {
        allocations: {
          where: { singleApp: { appGroupId: deployment.appGroupId, pendingDeletion: true } },
          select: { singleApp: { select: { name: true } } },
        },
      },
    });
    if (pendingGpu.length) {
      const removedServiceNames = pendingGpu.flatMap((device) =>
        device.allocations.map((claim) => this.serviceName(claim.singleApp.name)),
      );
      if (!removedServiceNames.length ||
          !await this.stackRolloutService.verifyRemovedGpuServiceTasks(
            stackName, removedServiceNames,
          )) {
        return this.rollbackAfterRuntimeFailure(
          deployment, snapshot,
          "GPU runtime cleanup unverified",
          "A removed GPU-backed service still has active tasks or a Swarm node is unavailable",
        );
      }
    }

    // Only a successfully converged gpu:0 rollout can detach a live app's GPU.
    // Capture candidates before the transaction; revalidate ownership and the
    // draft revision under the shared allocation lock before releasing.
    const detachedGpuCandidates = await this.prisma.gpuDevice.findMany({
      where: {
        allocations: {
          some: {
            singleApp: {
              appGroupId: deployment.appGroupId,
              pendingDeletion: false,
              gpu: 0,
            },
          },
        },
      },
      select: {
        uuid: true,
        allocations: {
          where: {
            singleApp: {
              appGroupId: deployment.appGroupId,
              pendingDeletion: false,
              gpu: 0,
            },
          },
          select: {
            singleAppId: true,
            singleApp: { select: { name: true } },
          },
        },
      },
    });
    const snapshotGpuZeroIds = new Set(snapshot.singleApps
      .filter((app) => app.resources?.gpu === 0)
      .map((app) => app.id));
    const detachedGpu = detachedGpuCandidates.flatMap((device) =>
      device.allocations
        .filter((claim) => snapshotGpuZeroIds.has(claim.singleAppId))
        .map((claim) => ({ ...claim, uuid: device.uuid })));
    if (detachedGpu.length && !await this.stackRolloutService.verifyDetachedGpuServiceTasks(
      stackName, detachedGpu.map((claim) => this.serviceName(claim.singleApp.name)),
    )) {
      // Never commit a release while an old GPU task might still be running.
      return this.rollbackAfterRuntimeFailure(
        deployment, snapshot,
        "GPU runtime detach unverified",
        "Current GPU-free service specification or historical Swarm tasks could not be verified",
      );
    }

    const completed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('resourceportal:capacity:swarm', 0)) IS NULL`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      const executionLease = await lockDeploymentExecution(tx, deploymentId, workerId);
      const deletedSingleApps = await tx.singleApp.findMany({
        where: {
          appGroupId: deployment.appGroupId,
          pendingDeletion: true,
        },
        select: {
          id: true,
          name: true,
        },
      });

      if (deletedSingleApps.length > 0) {
        const ids = deletedSingleApps.map((singleApp) => singleApp.id);
        // Docker stack --prune + rollout verified no removed services remain.
        // Failed rollout keeps the GPU reservation for rollback.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
        const affected = await tx.gpuAllocation.findMany({
          where: { singleAppId: { in: ids } },
          select: { gpuUuid: true },
        });
        await tx.gpuAllocation.deleteMany({ where: { singleAppId: { in: ids } } });
        for (const gpuUuid of new Set(affected.map((claim) => claim.gpuUuid))) {
          await reconcileGpuPrimary(tx, gpuUuid);
        }
        // Transitional safety for rows written before the join table existed.
        await tx.gpuDevice.updateMany({
          where: { allocatedSingleAppId: { in: ids }, allocations: { none: {} } },
          data: { allocatedSingleAppId: null, allocationState: "Free", allocatedAt: null },
        });
        await tx.singleApp.deleteMany({ where: { id: { in: ids } } });
      }

      if (detachedGpu.length) {
        // Freeze reservation changes before checking the latest draft
        // revision; reading it before acquiring this lock races with reserve().
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
      }
      const appGroup = await tx.appGroup.findUniqueOrThrow({
        where: { id: deployment.appGroupId },
        select: { runtimeDraftRevision: true },
      });
      if (detachedGpu.length) {
        // A concurrently edited draft is not the deployed configuration.
        // Preserve its reservation and require a fresh rollout instead.
        if (appGroup.runtimeDraftRevision === deployment.sourceDraftRevision) {
          for (const claim of detachedGpu) {
            const released = await tx.gpuAllocation.deleteMany({
              where: {
                gpuUuid: claim.uuid,
                singleAppId: claim.singleAppId,
                singleApp: {
                  appGroupId: deployment.appGroupId,
                  gpu: 0,
                  pendingDeletion: false,
                },
              },
            });
            if (released.count !== 1) {
              throw new ConflictException("GpuDetachOwnershipChanged");
            }
            await reconcileGpuPrimary(tx, claim.uuid);
          }
        }
      }
      const isExplicitRollback = deployment.rollbackTargetVersion !== null;
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner: workerId, leaseExpiresAt: { gt: executionLease.now }, status: deployment.status },
        data: {
          phase: DeploymentPhase.Completed,
          status: isExplicitRollback
            ? DeploymentStatus.RolledBack
            : DeploymentStatus.Succeeded,
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      await tx.appGroup.update({
        where: { id: deployment.appGroupId },
        data: {
          currentDeploymentVersion: isExplicitRollback
            ? deployment.rollbackTargetVersion
            : deployment.version,
          hasPendingChanges: isExplicitRollback
            ? true
            : appGroup.runtimeDraftRevision !== deployment.sourceDraftRevision,
          ...(isExplicitRollback
            ? {
                status: "Ready",
                driftStatus: "InSync",
              }
            : {}),
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: DeploymentPhase.Completed,
        level: "Info",
        message: this.truncate(
          isExplicitRollback
            ? `Rolled back to deployment v${deployment.rollbackTargetVersion}\n${result.message}\n${result.details}`
            : `${result.message}\n${result.details}`,
          2000,
        ),
      });

      if (deletedSingleApps.length > 0) {
        await this.createDeploymentEvent(tx, deploymentId, {
          phase: DeploymentPhase.Cleanup,
          level: "Info",
          message: `Deleted ${deletedSingleApps.length} pending single app(s): ${deletedSingleApps
            .map((singleApp) => singleApp.name)
            .join(", ")}`,
        });
      }

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    if (this.runtimeDrift) {
      try {
        await this.runtimeDrift.reconcileOne(deployment.appGroupId);
      } catch (error) {
        this.logger.warn(
          "Post-rollout runtime observation failed for AppGroup " +
            deployment.appGroupId +
            ": " +
            (error instanceof Error ? error.message : "unknown error"),
        );
      }
    }

    return mapAppGroupDeployment(completed);
  }

  private async rollbackAfterRuntimeFailure(
    deployment: {
      id: string;
      appGroupId: string;
      version: number;
      leaseOwner: string | null;
      leaseExpiresAt: Date | null;
      stackConfig: string | null;
      sourceDraftRevision: number;
    },
    failedSnapshot: StackConfigSnapshot,
    message: string,
    details: string,
  ) {
    const rollbackTarget = await this.prisma.appGroupDeployment.findFirst({
      where: {
        appGroupId: deployment.appGroupId,
        status: DeploymentStatus.Succeeded,
        version: { lt: deployment.version },
      },
      orderBy: { version: "desc" },
    });

    if (!rollbackTarget?.stackConfig) {
      return this.failDeploymentWithPhase(deployment.id, deployment.leaseOwner!, {
        phase: DeploymentPhase.WaitingForRollout,
        errorCode: "RolloutFailed",
        errorMessage: this.truncate(`${message}\n${details}`, 2000),
      });
    }

    await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deployment.id, deployment.leaseOwner);
      await tx.appGroupDeployment.update({
        where: { id: deployment.id, leaseOwner: deployment.leaseOwner, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.Deploying },
        data: {
          status: DeploymentStatus.RollingBack,
          phase: DeploymentPhase.RollingBack,
          rollbackTargetVersion: rollbackTarget.version,
          errorCode: "RolloutFailed",
          errorMessage: this.truncate(`${message}\n${details}`, 2000),
          heartbeatAt: new Date(),
        },
      });

      await this.createDeploymentEvent(tx, deployment.id, {
        phase: DeploymentPhase.WaitingForRollout,
        level: "Error",
        message: this.truncate(`${message}\n${details}`, 2000),
      });

      await this.createDeploymentEvent(tx, deployment.id, {
        phase: DeploymentPhase.RollingBack,
        level: "Info",
        message: `Rolling back to deployment v${rollbackTarget.version}`,
      });
      await assertExecutionLeaseCurrent(tx, executionLease);
    });

    const rollbackSnapshot = this.parseStackConfig(rollbackTarget.stackConfig);
    const stackName = this.stackName(deployment.appGroupId);
    const rollbackArtifact = await this.ensureDeploymentArtifact(
      rollbackTarget.id, { deploymentId: deployment.id, owner: deployment.leaseOwner! },
    );
    const applyResult = await this.applyWithScopedRegistryAuth(rollbackSnapshot, {
      stackName,
      renderedStack: rollbackArtifact.renderedStack,
      artifactSha256: rollbackArtifact.sha256,
      appGroupId: deployment.appGroupId,
      beforeApply: async () => { await this.assertLiveExecutionLease(deployment.id, deployment.leaseOwner!); },
    });

    if (applyResult.exitCode !== 0) {
      return this.markRollbackFailed(
        deployment.id,
        rollbackTarget.version,
        deployment.leaseOwner,
        `Rollback stack deploy failed\n${applyResult.command}\n${
          applyResult.stderr ||
          applyResult.stdout ||
          `Exit code ${applyResult.exitCode}`
        }`,
      );
    }

    const rolloutResult = await this.stackRolloutService.waitForRollout({
      stackName,
      expectedServices: rollbackSnapshot.singleApps.map((singleApp) => ({
        name: `${stackName}_${this.serviceName(singleApp.name)}`,
        desiredReplicas: this.effectiveReplicas(rollbackSnapshot, singleApp),
      })),
    });

    if (!rolloutResult.success) {
      return this.markRollbackFailed(
        deployment.id,
        rollbackTarget.version,
        deployment.leaseOwner,
        `${rolloutResult.message}\n${rolloutResult.details}`,
      );
    }

    const rolledBack = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deployment.id, deployment.leaseOwner);
      const next = await tx.appGroupDeployment.update({
        where: { id: deployment.id, leaseOwner: deployment.leaseOwner, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.RollingBack },
        data: {
          status: DeploymentStatus.RolledBack,
          phase: DeploymentPhase.Completed,
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
        },
      });

      await tx.appGroup.update({
        where: { id: deployment.appGroupId },
        data: {
          currentDeploymentVersion: rollbackTarget.version,
          hasPendingChanges: true,
        },
      });

      await this.createDeploymentEvent(tx, deployment.id, {
        phase: DeploymentPhase.Completed,
        level: "Info",
        message: `Rolled back to deployment v${rollbackTarget.version}`,
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(rolledBack);
  }

  private async markRollbackFailed(
    deploymentId: string,
    rollbackTargetVersion: number,
    leaseOwner: string | null,
    message: string,
  ) {
    const failed = await this.prisma.$transaction(async (tx) => {
      const executionLease = await lockDeploymentExecution(tx, deploymentId, leaseOwner);
      const next = await tx.appGroupDeployment.update({
        where: { id: deploymentId, leaseOwner, leaseExpiresAt: { gt: executionLease.now }, status: DeploymentStatus.RollingBack },
        data: {
          status: DeploymentStatus.RollbackFailed,
          phase: DeploymentPhase.Completed,
          errorCode: "RollbackFailed",
          errorMessage: this.truncate(message, 2000),
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
          appGroup: {
            update: {
              status: "Error",
              driftStatus: "Unknown",
            },
          },
        },
      });

      await this.createDeploymentEvent(tx, deploymentId, {
        phase: DeploymentPhase.Completed,
        level: "Error",
        message: this.truncate(
          `Rollback to deployment v${rollbackTargetVersion} failed\n${message}`,
          2000,
        ),
      });

      await finalizeDeploymentMirror(tx, executionLease, next);
      return next;
    });

    return mapAppGroupDeployment(failed);
  }

  private renderService(
    snapshot: StackConfigSnapshot,
    singleApp: StackConfigSingleApp,
  ) {
    const environment = this.renderEnvironment(singleApp);
    const uuid = singleApp.resources.gpu > 0 ? singleApp.resources.gpuUuid : null;
    const gpuNodeId = singleApp.resources.gpu > 0 ? singleApp.resources.gpuNodeId : null;
    if (singleApp.resources.gpu > 0 && (
      singleApp.resources.gpu !== 1 ||
      !uuid ||
      !/^GPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid) ||
      !gpuNodeId ||
      !/^[a-z0-9]{20,64}$/.test(gpuNodeId)
    )) {
      throw new ConflictException("GpuNotAvailable");
    }
    // Tenant environment must not expose other tenants' GPU devices.
    environment.NVIDIA_VISIBLE_DEVICES = uuid ?? "void";

    return this.withoutUndefined({
      image: singleApp.image,
      labels: this.renderWorkloadLabels(snapshot, singleApp),
      environment: this.isEmptyRecord(environment) ? undefined : environment,
      command: singleApp.command.length > 0 ? singleApp.command : undefined,
      entrypoint: singleApp.entrypoint ?? undefined,
      working_dir: singleApp.workingDir ?? undefined,
      user: singleApp.user ?? undefined,
      read_only: singleApp.readOnlyRootFilesystem ? true : undefined,
      stop_grace_period: `${singleApp.stopGracePeriodSeconds}s`,
      healthcheck: this.renderHealthCheck(singleApp.healthCheck),
      networks: this.renderServiceNetworks(singleApp),
      volumes:
        singleApp.volumes.length > 0
          ? singleApp.volumes.map((volume) =>
              renderRuntimeVolumeMount({
                runtimeRoot:
                  this.config?.get<string>(
                    "RESOURCE_VOLUME_RUNTIME_ROOT",
                    DEFAULT_VOLUME_RUNTIME_ROOT,
                  ) ?? DEFAULT_VOLUME_RUNTIME_ROOT,
                tenantId: snapshot.appGroup.tenantId,
                volumeId: volume.volumeId,
                mountPath: volume.mountPath,
                mode: volume.mode,
              }),
            )
          : undefined,
      secrets:
        singleApp.secrets.length > 0
          ? singleApp.secrets.map((secret) => ({
              source: this.secretAlias(secret),
              target: secret.targetName ?? secret.name ?? secret.id,
            }))
          : undefined,
      configs:
        singleApp.configs.length > 0
          ? singleApp.configs.map((config) => ({
              source: this.configAlias(config),
              target: config.targetPath,
            }))
          : undefined,
      deploy: {
        replicas: this.effectiveReplicas(snapshot, singleApp),
        resources: {
          limits: {
            cpus: singleApp.resources.cpu,
            memory: `${singleApp.resources.memoryBytes}B`,
          },
          reservations: undefined,
        },
        // NVIDIA_VISIBLE_DEVICES selects the device through the NVIDIA
        // container runtime. No discrete generic resource is reserved so that
        // several apps can share one physical GPU; the node constraint still
        // pins every task to the host that owns the UUID.
        restart_policy: this.renderRestartPolicy(singleApp.restartPolicy),
        update_config: this.renderUpdatePolicy(singleApp.updatePolicy),
        placement: this.withoutUndefined({
          constraints: [
            ...storagePlacementConstraints(singleApp.volumes.length > 0),
            ...(gpuNodeId ? [`node.id == ${gpuNodeId}`] : []),
          ],
        }),
        labels: this.renderTraefikLabels(snapshot, singleApp),
      },
    });
  }

  private renderWorkloadLabels(
    snapshot: StackConfigSnapshot,
    singleApp: StackConfigSingleApp,
  ) {
    return this.withoutUndefined({
      "resourceportal.workload": "tenant",
      "resourceportal.app-group-id": snapshot.appGroup.id,
      "resourceportal.tenant-id": snapshot.appGroup.tenantId,
      "resourceportal.single-app-id": singleApp.id,
      "resourceportal.network-ids":
        (singleApp.networkAttachments?.length ?? 0) > 0
          ? singleApp.networkAttachments
              ?.map((attachment) => attachment.network.id)
              .sort()
              .join(",")
          : undefined,
    });
  }

  private renderRestartPolicy(policy: Record<string, unknown>) {
    return this.withoutUndefined({
      condition: policy.condition,
      delay: this.seconds(policy.delaySeconds),
      max_attempts: policy.maxAttempts,
      window: this.seconds(policy.windowSeconds),
    });
  }

  private renderUpdatePolicy(policy: Record<string, unknown>) {
    return this.withoutUndefined({
      parallelism: policy.parallelism,
      delay: this.seconds(policy.delaySeconds),
      order: policy.order,
      failure_action: "pause",
    });
  }

  private renderHealthCheck(healthCheck: unknown) {
    if (
      !healthCheck ||
      typeof healthCheck !== "object" ||
      Array.isArray(healthCheck)
    ) {
      return undefined;
    }

    const value = healthCheck as Record<string, unknown>;
    const command = value.command;

    if (typeof command !== "string" || command.trim().length === 0) {
      return undefined;
    }

    return this.withoutUndefined({
      test: ["CMD-SHELL", command],
      interval: this.seconds(value.intervalSeconds),
      timeout: this.seconds(value.timeoutSeconds),
      retries: typeof value.retries === "number" ? value.retries : undefined,
      start_period: this.seconds(value.startPeriodSeconds),
    });
  }

  private renderTraefikLabels(
    snapshot: StackConfigSnapshot,
    singleApp: StackConfigSingleApp,
  ) {
    // A stopped service must not claim a hostname in Traefik even if it
    // retains an old domain attachment for a later verified reactivation.
    if (this.effectiveReplicas(snapshot, singleApp) === 0) return undefined;
    return renderTraefikLabels(singleApp, {
      certResolver: this.config?.get<string>("TRAEFIK_CERT_RESOLVER"),
      swarmNetwork: appGroupNetworkName(snapshot.appGroup.id),
    });
  }

  private renderNetworks(snapshot: StackConfigSnapshot) {
    const networks: Record<string, { external: true; name: string }> = {
      default: {
        external: true,
        name: appGroupNetworkName(snapshot.appGroup.id),
      },
    };
    for (const singleApp of snapshot.singleApps) {
      for (const attachment of singleApp.networkAttachments ?? []) {
        networks[networkComposeAlias(attachment.network.id)] = {
          external: true,
          name: attachment.network.swarmNetworkName,
        };
      }
    }
    return networks;
  }

  private renderServiceNetworks(singleApp: StackConfigSingleApp) {
    const attachments = singleApp.networkAttachments ?? [];
    if (attachments.length === 0) return ["default"];
    return {
      default: {},
      ...Object.fromEntries(
        attachments.map((attachment) => [
          networkComposeAlias(attachment.network.id),
          {
            aliases: [networkAttachmentAlias(attachment.id)],
          },
        ]),
      ),
    };
  }

  private renderNetworkMetadata(snapshot: StackConfigSnapshot) {
    const networks = new Map<
      string,
      {
        id: string;
        tenantId: string;
        cidr: string;
        overlayCidr: string;
        swarmNetworkName: string;
      }
    >();
    for (const singleApp of snapshot.singleApps) {
      for (const attachment of singleApp.networkAttachments ?? []) {
        networks.set(attachment.network.id, {
          id: attachment.network.id,
          tenantId: snapshot.appGroup.tenantId,
          cidr: attachment.network.cidr,
          overlayCidr: attachment.network.overlayCidr,
          swarmNetworkName: attachment.network.swarmNetworkName,
        });
      }
    }
    return networks.size > 0 ? [...networks.values()] : undefined;
  }

  private renderSecrets(snapshot: StackConfigSnapshot) {
    const secrets = new Map<string, { external: true; name: string }>();

    for (const singleApp of snapshot.singleApps) {
      for (const secret of singleApp.secrets) {
        secrets.set(this.secretAlias(secret), {
          external: true,
          name:
            secret.dockerSecretName ??
            this.secretName(secret.id, secret.valueVersion),
        });
      }
    }

    return secrets.size > 0 ? Object.fromEntries(secrets) : undefined;
  }

  private renderConfigs(snapshot: StackConfigSnapshot) {
    const configs = new Map<string, { external: true; name: string }>();

    for (const singleApp of snapshot.singleApps) {
      for (const config of singleApp.configs) {
        configs.set(this.configAlias(config), {
          external: true,
          name:
            config.dockerConfigName ??
            this.configName(config.configId, config.contentVersion),
        });
      }
    }

    return configs.size > 0 ? Object.fromEntries(configs) : undefined;
  }

  private renderEnvironment(singleApp: StackConfigSingleApp) {
    return {
      ...Object.fromEntries(
        singleApp.variables.map((variable) => [
          variable.targetName,
          revealSensitiveValue(
            variable.targetName,
            variable.value,
            this.encryption,
          ),
        ]),
      ),
      ...revealSensitiveEnvironment(singleApp.environment, this.encryption),
    };
  }

  private effectiveReplicas(
    snapshot: StackConfigSnapshot,
    singleApp: StackConfigSingleApp,
  ) {
    if (
      snapshot.appGroup.runtimeState !== "Running" ||
      singleApp.runtimeState !== "Running"
    ) {
      return 0;
    }

    return singleApp.desiredReplicas;
  }

  private seconds(value: unknown) {
    return typeof value === "number" ? `${value}s` : undefined;
  }

  private serviceName(name: string) {
    return name.replaceAll("-", "_");
  }

  private volumeName(name: string) {
    return `rp_${name.replaceAll("-", "_")}`;
  }

  private secretAlias(secret: { id: string; valueVersion: number }) {
    return this.secretName(secret.id, secret.valueVersion);
  }

  private secretName(secretId: string, valueVersion: number) {
    return `rp_secret_${secretId.replaceAll("-", "_")}_v${valueVersion}`;
  }

  private configAlias(config: { configId: string; contentVersion: number }) {
    return this.configName(config.configId, config.contentVersion);
  }

  private configName(configId: string, contentVersion: number) {
    return `rp_config_${configId.replaceAll("-", "_")}_v${contentVersion}`;
  }

  private stackName(appGroupId: string) {
    return `rp_${appGroupId.replaceAll("-", "_")}`;
  }

  private truncate(value: string, maxLength: number) {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
  }

  private isEmptyRecord(value: Record<string, unknown>) {
    return Object.keys(value).length === 0;
  }

  private withoutUndefined<T extends Record<string, unknown>>(value: T) {
    return Object.fromEntries(
      Object.entries(value).filter(([, entry]) => entry !== undefined),
    );
  }

  private createDeploymentEvent(
    tx: Prisma.TransactionClient,
    deploymentId: string,
    event: {
      phase: DeploymentPhase;
      level: "Info" | "Warning" | "Error";
      message: string;
    },
  ) {
    return tx.deploymentEvent.create({
      data: {
        deploymentId,
        phase: event.phase,
        level: event.level,
        message: event.message,
      },
    });
  }
}
