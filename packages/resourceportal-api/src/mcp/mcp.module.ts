import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { PrismaModule } from "../prisma/prisma.module";
import { AdminMcpAccessGuard } from "./admin-mcp-access.guard";
import { PlatformAdminGuard } from "../auth/platform-admin.guard";
import { AdminMcpAuditService } from "./admin-mcp-audit.service";
import {
  AdminMcpController,
  AdminMcpCatalogController,
  AdminMcpOAuthMetadataController,
} from "./admin-mcp.controller";
import { AdminMcpProtocolService } from "./admin-mcp-protocol.service";
import {
  McpOAuthAuthorizationServerMetadataController,
  TenantMcpController,
  TenantMcpOAuthMetadataController,
  TenantMcpSettingsController,
} from "./tenant-mcp.controller";
import { McpOAuthDcrController } from "./mcp-oauth-dcr.controller";
import { McpOAuthDcrService } from "./mcp-oauth-dcr.service";
import { TenantMcpAccessGuard } from "./tenant-mcp-access.guard";
import { McpResourceOAuthController, McpResourceOAuthDiscoveryController } from "./mcp-resource-oauth.controller";
import { McpIdentityRegistrationAdminController } from "./mcp-identity-registration-admin.controller";
import { TenantMcpProtocolService } from "./tenant-mcp-protocol.service";
import { TenantMcpSettingsService } from "./tenant-mcp-settings.service";

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [
    TenantMcpSettingsController,
    TenantMcpController,
    TenantMcpOAuthMetadataController,
    AdminMcpController,
    AdminMcpCatalogController,
    AdminMcpOAuthMetadataController,
    McpOAuthAuthorizationServerMetadataController,
    McpOAuthDcrController,
    McpResourceOAuthController,
    McpResourceOAuthDiscoveryController,
    McpIdentityRegistrationAdminController,
  ],
  providers: [
    TenantMcpSettingsService,
    TenantMcpAccessGuard,
    TenantMcpProtocolService,
    AdminMcpAccessGuard,
    PlatformAdminGuard,
    AdminMcpAuditService,
    AdminMcpProtocolService,
    McpOAuthDcrService,
  ],
})
export class McpModule {}
