import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { PrismaModule } from "../prisma/prisma.module";
import { SecurityModule } from "../security/security.module";
import { TenantOidcModule } from "../tenant-oidc/tenant-oidc.module";
import { AppEntitlementVerificationController } from "./app-entitlement-verification.controller";
import { AppEntitlementVerificationService } from "./app-entitlement-verification.service";
import { AppConsumersController, MembershipAppGrantsController } from "./app-consumers.controller";
import { AppConsumerActionController } from "./app-consumer-action.controller";
import { AppConsumerActionService } from "./app-consumer-action.service";
import { AppConsumersService } from "./app-consumers.service";
import { McpDcrClientVerifierService } from "./mcp-dcr-client-verifier.service";

@Module({
  imports: [PrismaModule, TenantOidcModule, AuthModule, SecurityModule],
  controllers: [
    MembershipAppGrantsController,
    AppConsumersController,
    AppConsumerActionController,
    AppEntitlementVerificationController,
  ],
  providers: [
    AppConsumersService,
    AppConsumerActionService,
    McpDcrClientVerifierService,
    AppEntitlementVerificationService,
  ],
  exports: [AppConsumersService],
})
export class AppConsumersModule {}
