import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { JWTPayload } from "jose";
import { OidcAuthService } from "../auth/oidc-auth.service";
import { AuthenticatedServiceIdentity } from "../auth/types";
import { PrismaService } from "../prisma/prisma.service";
import { RateLimitService } from "../security/rate-limit.service";
import { AppConsumersService } from "./app-consumers.service";

export type AppEntitlementVerificationResult =
  | { authorized: true; principal: { id: string } }
  | { authorized: false };

export type AppEntitlementVerificationInput = {
  clientId: string;
  assertion: string;
};

@Injectable()
export class AppEntitlementVerificationService {
  private readonly logger = new Logger("AppEntitlementVerification");

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly consumers: AppConsumersService,
    private readonly oidc: OidcAuthService,
    private readonly rateLimit: RateLimitService,
  ) {}

  async verify(
    tenantId: string,
    caller: AuthenticatedServiceIdentity | undefined,
    input: AppEntitlementVerificationInput,
  ): Promise<AppEntitlementVerificationResult> {
    this.assertCaller(tenantId, caller);
    await this.assertRateLimit(tenantId, caller);

    const issuer = (this.config.get<string>("OIDC_ISSUER_URL") ?? "").replace(/\/$/, "");
    if (!issuer.startsWith("https://")) {
      this.deny("issuer_unavailable", tenantId, caller, input.clientId);
      throw new ServiceUnavailableException("Entitlement verification unavailable");
    }

    let claims: JWTPayload;
    try {
      claims = await this.oidc.verifyTenantIdentityAssertion(input.assertion);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        this.deny("assertion_verifier_unavailable", tenantId, caller, input.clientId);
        throw error;
      }
      this.deny("assertion_invalid", tenantId, caller, input.clientId);
      throw new UnauthorizedException("User assertion is invalid");
    }

    const subject = typeof claims.sub === "string" ? claims.sub : "";
    if (!/^\d{1,64}$/.test(subject)) {
      this.deny("assertion_subject_invalid", tenantId, caller, input.clientId);
      throw new UnauthorizedException("User assertion is invalid");
    }

    const assertionClientId = this.assertionClientId(claims);
    if (!assertionClientId) {
      this.deny("assertion_client_missing", tenantId, caller, input.clientId);
      throw new UnauthorizedException("User assertion is invalid");
    }

    const assertionApplication = await this.dbCall(
      "assertion_application_unavailable",
      tenantId,
      caller,
      input.clientId,
      () => this.prisma.oAuthApplication.findUnique({
        where: { clientId: assertionClientId },
        select: { tenantId: true, zitadelProjectId: true },
      }),
    );
    if (!assertionApplication || assertionApplication.tenantId !== tenantId) {
      this.deny("assertion_client_tenant_mismatch", tenantId, caller, input.clientId);
      throw new ForbiddenException("User assertion is not valid for this tenant");
    }

    if (!this.audienceMatches(claims.aud, assertionClientId, assertionApplication.zitadelProjectId)) {
      this.deny("assertion_audience_mismatch", tenantId, caller, input.clientId);
      throw new ForbiddenException("User assertion audience is not valid for the application");
    }

    const principal = await this.dbCall(
      "entitlement_store_unavailable",
      tenantId,
      caller,
      input.clientId,
      () => this.consumers.evaluateClientToken(issuer, subject, input.clientId, tenantId),
    );
    if (!principal) {
      this.logDecision("denied", "entitlement_denied", tenantId, caller, input.clientId);
      return { authorized: false };
    }

    this.logDecision("allowed", "entitled", tenantId, caller, input.clientId);
    return { authorized: true, principal: { id: principal.userId } };
  }

  private assertCaller(
    tenantId: string,
    caller: AuthenticatedServiceIdentity | undefined,
  ): asserts caller is AuthenticatedServiceIdentity {
    if (!caller || caller.status !== "Active" || !caller.tenantId ||
        caller.tenantId !== tenantId) {
      throw new ForbiddenException("Tenant service identity required");
    }
  }

  private async assertRateLimit(tenantId: string, caller: AuthenticatedServiceIdentity) {
    let limit: { allowed: boolean; retryAfterSeconds: number };
    try {
      limit = await this.rateLimit.consumeWithPolicy(
        `app-entitlement-verify:${tenantId}:${caller.id}`,
        { maxRequests: 120, windowSeconds: 60 },
      );
    } catch {
      this.deny("rate_limiter_unavailable", tenantId, caller, "-");
      throw new ServiceUnavailableException("Entitlement verification unavailable");
    }
    if (!limit.allowed) {
      this.deny("rate_limited", tenantId, caller, "-");
      throw new HttpException(
        {
          code: "APP_ENTITLEMENT_RATE_LIMITED",
          message: "Too many entitlement verification requests",
          retryAfterSeconds: limit.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private assertionClientId(claims: JWTPayload): string | undefined {
    const azp = typeof claims.azp === "string" && claims.azp.length > 0 ? claims.azp : undefined;
    const clientId = typeof claims.client_id === "string" && claims.client_id.length > 0
      ? claims.client_id
      : undefined;
    if (azp && clientId && azp !== clientId) return undefined;
    const value = azp ?? clientId;
    return value && value.length <= 200 ? value : undefined;
  }

  private audienceMatches(
    aud: JWTPayload["aud"],
    clientId: string,
    projectId: string | null | undefined,
  ): boolean {
    const values = Array.isArray(aud) ? aud : typeof aud === "string" ? [aud] : [];
    const expected = new Set([clientId, ...(projectId ? [projectId] : [])]);
    return values.some((value) => typeof value === "string" && expected.has(value));
  }

  private async dbCall<T>(
    reason: string,
    tenantId: string,
    caller: AuthenticatedServiceIdentity,
    clientId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.deny(reason, tenantId, caller, clientId);
      throw new ServiceUnavailableException("Entitlement verification unavailable");
    }
  }

  private deny(
    reason: string,
    tenantId: string,
    caller: AuthenticatedServiceIdentity,
    clientId: string,
  ) {
    this.logDecision("denied", reason, tenantId, caller, clientId);
  }

  private logDecision(
    result: "allowed" | "denied",
    reason: string,
    tenantId: string,
    caller: AuthenticatedServiceIdentity,
    clientId: string,
  ) {
    const entry = JSON.stringify({
      code: "APP_ENTITLEMENT_VERIFY",
      result,
      reason,
      tenantId,
      callerServiceIdentityId: caller.id,
      targetClientId: clientId.slice(0, 200),
    });
    if (result === "allowed") this.logger.log(entry);
    else this.logger.warn(entry);
  }
}
