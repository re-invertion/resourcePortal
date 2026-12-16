import { Controller, Get, Optional, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Public } from "../auth/public.decorator";
import { OidcAuthService } from "../auth/oidc-auth.service";
import { WorkerRuntimeObservabilityService } from "../observability/worker-runtime-observability.service";
import { AllowDuringPlatformMaintenance } from "../platform-maintenance/allow-during-platform-maintenance.decorator";
import { PrismaService } from "../prisma/prisma.service";
import { TenantOidcAutoRolloutService } from "../tenant-oidc/tenant-oidc-auto-rollout.service";
import { McpUpstreamLoginService } from "../auth/mcp-upstream-login.service";

@Public()
@AllowDuringPlatformMaintenance()
@Controller("health")
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly workerObservability?: WorkerRuntimeObservabilityService,
    @Optional()
    private readonly config?: ConfigService,
    @Optional()
    private readonly tenantOidcRollout?: TenantOidcAutoRolloutService,
    @Optional() private readonly oidcAuth?: OidcAuthService,
    @Optional() private readonly mcpUpstreamLogin?: McpUpstreamLoginService,
  ) {}

  @Get()
  async getHealth() {
    return this.getReadiness();
  }

  @Get("live")
  getLiveness() {
    const version = this.releaseVersion();
    return {
      status: "ok",
      service: "resource-portal-api",
      ...(version ? { version } : {}),
    };
  }

  @Get("worker")
  async getWorkerHealth() {
    if (!this.workerObservability) {
      return {
        status: "degraded",
        service: "resource-portal-worker",
        workers: { total: 0, active: 0, stale: 0 },
        reconciliations: { failing: 0 },
      };
    }
    return this.workerObservability.workerHealth();
  }

  // Minimal public status survives page reloads and independent UI sessions.
  // Never return operation input, actor identity, worker logs, or credentials.
  @Get("upgrade")
  async getUpgradeState() {
    const operation = await this.prisma.operation.findFirst({
      where: { type: "PLATFORM_RELEASE_UPDATE", tenantId: null },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, phase: true, createdAt: true, completedAt: true },
    });
    const updating = operation?.status === "Pending" || operation?.status === "Running";
    return {
      updating,
      status: operation?.status ?? null,
      phase: updating ? operation?.phase ?? null : null,
      startedAt: updating ? operation?.createdAt ?? null : null,
      completedAt: !updating ? operation?.completedAt ?? null : null,
      version: this.releaseVersion() ?? null,
    };
  }

  @Get("ready")
  async getReadiness() {
    await this.prisma.$queryRaw`SELECT 1`;
    const version = this.releaseVersion();

    return {
      status: "ok",
      service: "resource-portal-api",
      ...(version ? { version } : {}),
      dependencies: {
        postgres: "ok",
      },
    };
  }

  // Public minimal readiness for the installer. Never expose tenant IDs,
  // membership information, management credentials or grant details.
  @Get("oidc")
  async getOidcConnectivity() {
    if (!this.oidcAuth) throw new ServiceUnavailableException("OIDC readiness is unavailable");
    await this.oidcAuth.probeIssuerConnectivity();
    return { status: "ready", service: "resource-portal-oidc" };
  }

  @Get("tenant-oidc")
  async getTenantOidcReadiness() {
    const readiness = this.tenantOidcRollout
      ? await this.tenantOidcRollout.readiness()
      : { status: "pending" as const };
    if (readiness.status !== "ready") {
      throw new ServiceUnavailableException({ status: readiness.status });
    }
    return { status: "ready", service: "resource-portal-tenant-oidc" };
  }

  // Aggregate, sanitized counts only. No tenant ids, client ids or secrets
  // are returned before an authenticated operator inspects a specific client.
  @Get("mcp-identity-registration")
  async getMcpIdentityRegistrationHealth() {
    if (!this.mcpUpstreamLogin) {
      throw new ServiceUnavailableException("MCP identity registration diagnostics are unavailable");
    }
    const summary = await this.mcpUpstreamLogin.registrationDiagnostics();
    return {
      status: summary.pending === 0 && summary.uncertain === 0 ? "ok" : "degraded",
      service: "resource-portal-mcp-identity-registration",
      ...summary,
    };
  }

  private releaseVersion() {
    return this.config?.get<string>("RESOURCEPORTAL_VERSION")?.trim() || undefined;
  }
}
