import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from "@nestjs/common";
import { ApiOperation, ApiResponse } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { FastifyRequest } from "fastify";
import { Authenticated } from "../auth/authenticated.decorator";
import { AppEntitlementVerificationService } from "./app-entitlement-verification.service";

export class VerifyAppEntitlementDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  clientId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(16384)
  assertion!: string;
}

/**
 * Runtime exact-client authorization decision for tenant applications with
 * more than one authenticated interface. Callers must authenticate as a
 * tenant Service Identity; users are proven only by a verified RP-issuer
 * assertion bound to a registered client of that same tenant.
 */
@Authenticated()
@Controller("tenants/:tenantId/app-entitlements")
export class AppEntitlementVerificationController {
  constructor(private readonly service: AppEntitlementVerificationService) {}

  @Post("verify")
  @HttpCode(200)
  @ApiOperation({
    summary: "Verify exact-client entitlement for a verified user assertion",
    description:
      "Authenticated tenant service identity only. Returns minimal principal ID when the verified user has an active membership, SSO capability and enabled grant for the target client in the same tenant.",
  })
  @ApiResponse({ status: 200, description: "Authorization decision; no management data." })
  @ApiResponse({ status: 401, description: "Assertion signature, issuer or expiry is invalid." })
  @ApiResponse({ status: 403, description: "Caller or assertion is outside its tenant/client scope." })
  @ApiResponse({ status: 503, description: "Verification unavailable; request fails closed." })
  verify(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body() dto: VerifyAppEntitlementDto,
    @Req() request: FastifyRequest,
  ) {
    return this.service.verify(tenantId, request.serviceIdentity, {
      clientId: dto.clientId,
      assertion: dto.assertion,
    });
  }
}
