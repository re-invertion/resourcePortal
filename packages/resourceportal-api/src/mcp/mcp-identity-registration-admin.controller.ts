import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from "@nestjs/common";
import { PlatformAdminGuard } from "../auth/platform-admin.guard";
import { McpUpstreamLoginService } from "../auth/mcp-upstream-login.service";
import { PrismaService } from "../prisma/prisma.service";

/**
 * Supported operator reconciliation for Tenant MCP identity-only upstream
 * DCR reservations (#585). Read-only by default; reconcile completes local
 * convergence for a validated `observedClientId` without any upstream POST.
 * It never deletes or registers a ZITADEL client.
 */
@Controller("platform/mcp-oauth/upstream-registrations")
@UseGuards(PlatformAdminGuard)
export class McpIdentityRegistrationAdminController {
  constructor(
    private readonly upstream: McpUpstreamLoginService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  async diagnostics() {
    const [summary, rows] = await Promise.all([
      this.upstream.registrationDiagnostics(),
      this.prisma.mcpOAuthUpstreamRegistration.findMany({
        select: {
          tenantId: true, status: true, observedClientId: true,
          observedClientValidated: true, createdAt: true, updatedAt: true,
        },
        orderBy: { createdAt: "asc" },
        take: 200,
      }),
    ]);
    return {
      summary,
      items: rows.map(row => ({
        tenantId: row.tenantId,
        state: this.describe(row.status),
        observedClientId: this.safeClientId(row.observedClientId),
        observedClientValidated: row.status === "Bound" ? true : row.observedClientValidated,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    };
  }

  @Post(":targetTenantId/reconcile")
  async reconcile(
    @Param("targetTenantId", new ParseUUIDPipe()) tenantId: string,
    @Body() body: { upstreamClientId?: unknown } = {},
  ) {
    const confirmed = body?.upstreamClientId;
    const result = await this.upstream.reconcileRegistration(
      tenantId,
      typeof confirmed === "string" ? confirmed : undefined,
    );
    return {
      tenantId,
      state: result.state,
      ...("upstreamClientId" in result && result.upstreamClientId
        ? { upstreamClientId: result.upstreamClientId } : {}),
      ...("observedClientId" in result && result.observedClientId
        ? { observedClientId: result.observedClientId } : {}),
    };
  }

  @Get(":targetTenantId")
  async tenant(@Param("targetTenantId", new ParseUUIDPipe()) tenantId: string) {
    const [bound, reservation] = await Promise.all([
      this.prisma.mcpOAuthUpstreamClient.findUnique({ where: { tenantId } }),
      this.prisma.mcpOAuthUpstreamRegistration.findUnique({ where: { tenantId } }),
    ]);
    if (!bound && !reservation) throw new NotFoundException("No MCP identity registration for tenant");
    return {
      tenantId,
      state: bound ? "Bound" : this.describe(reservation!.status),
      upstreamClientId: bound?.clientId ?? undefined,
      observedClientId: this.safeClientId(reservation?.observedClientId),
      observedClientValidated: bound ? true : reservation?.observedClientValidated ?? false,
    };
  }

  private describe(status: string): "Bound" | "Pending" | "Uncertain" {
    if (status === "Bound") return "Bound";
    if (status === "Pending") return "Pending";
    return "Uncertain";
  }

  private safeClientId(value: string | null | undefined): string | undefined {
    return typeof value === "string" && /^\d{1,64}$/.test(value) ? value : undefined;
  }
}
