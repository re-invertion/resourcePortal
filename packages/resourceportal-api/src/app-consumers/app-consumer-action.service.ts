import {
  ForbiddenException, Injectable, ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac, timingSafeEqual } from "node:crypto";
import { AppConsumersService } from "./app-consumers.service";
import { McpDcrClientVerifierService } from "./mcp-dcr-client-verifier.service";

type CallbackPayload = {
  function?: string;
  user?: { id?: string };
  application?: { client_id?: string };
};

/**
 * Fail-closed callback for an opt-in, separately certified ZITADEL Actions V2
 * preaccesstoken target. Never enable a global execution against a live issuer
 * until the exact-client authorization + refresh E2E and DB restore gates pass.
 */
@Injectable()
export class AppConsumerActionService {
  constructor(
    private readonly config: ConfigService,
    private readonly consumers: AppConsumersService,
    private readonly mcpDcr: McpDcrClientVerifierService,
  ) {}

  async authorize(
    raw: Buffer | undefined,
    signatureHeader: string | string[] | undefined,
  ): Promise<Record<string, never>> {
    if (this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_ENABLED") !== "true" ||
      this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_CERTIFIED") !== "true") {
      throw new ServiceUnavailableException("App Consumer authorization target disabled");
    }
    const signingKey = this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY");
    if (!signingKey || signingKey.length < 32) {
      throw new ServiceUnavailableException("App Consumer target signing key unavailable");
    }
    if (!raw || raw.length === 0 || raw.length > 1_000_000 ||
      typeof signatureHeader !== "string" ||
      !verifyActionSignature(raw, signatureHeader, signingKey)) {
      throw new UnauthorizedException("Invalid ZITADEL Action signature");
    }

    let payload: CallbackPayload;
    try {
      payload = JSON.parse(raw.toString("utf8")) as CallbackPayload;
    } catch {
      throw new ForbiddenException("Invalid Action payload");
    }
    // ZITADEL Actions V2 serializes the execution function as a namespaced
    // identifier, e.g. "function/preaccesstoken". The bare condition name is
    // used only in the management API. Require the exact signed webhook value.
    if (!payload || typeof payload !== "object" ||
      payload.function !== "function/preaccesstoken") {
      throw new ForbiddenException("Unsupported Action function");
    }
    const subject = payload.user?.id;
    const clientId = payload.application?.client_id;
    if (typeof subject !== "string" ||
      typeof clientId !== "string" || !clientId.trim()) {
      throw new ForbiddenException("ZITADEL Action user or client identity missing");
    }

    const issuer = this.config.get<string>("OIDC_ISSUER_URL")?.replace(/\/$/, "");
    if (!issuer?.startsWith("https://")) {
      throw new ServiceUnavailableException("Issuer not configured");
    }
    // RP provisions machine users with a UUIDv4. Never route UUIDs to human grants.
    if (!/^\d{1,64}$/.test(subject)) {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(subject)) {
        try {
          if (await this.consumers.mayIssueServiceIdentityToken(issuer, subject, clientId)) return {};
        } catch {
          throw new ForbiddenException("OIDC client access denied");
        }
      }
      throw new ForbiddenException("OIDC client access denied");
    }
    // A strictly separate confidential identity-only client may perform
    // first-time invitation verification. It requests no RP project audience
    // and its signed tokens are rejected by all normal RP bearer auth paths.
    // This is NOT a managed SSO application entitlement or a Web/CLI bypass:
    // the callback creates no session and atomically accepts a one-time invite.
    const inviteClient = this.config.get<string>("OIDC_INVITATION_CLIENT_ID");
    if (inviteClient && clientId === inviteClient) {
      if (this.config.get<string>("RP_INVITATION_ONBOARDING_ENABLED") !== "true" ||
          inviteClient === this.config.get<string>("OIDC_CLIENT_ID") ||
          inviteClient === this.config.get<string>("OIDC_CLI_CLIENT_ID")) {
        throw new ForbiddenException("Invitation-only OAuth client not authorized");
      }
      return {};
    }

    // Machine identities use their own ZITADEL machine client and are
    // unrelated to user OAuth application grants.
    try {
      if (await this.consumers.mayIssueServiceIdentityToken(
        issuer, subject, clientId,
      )) return {};
    } catch {
      throw new ForbiddenException("OIDC client access denied");
    }

    // RP Web AND the native RP CLI have independently registered OAuth
    // clients. The issuer-global pre-token action applies to both. Each now
    // requires its OWN explicit tenant-scoped native-client grant + sso-login.
    // Check the signed subject in RP's DB; never trust a name or email.
    const nativeClients = [
      this.config.get<string>("OIDC_CLIENT_ID"),
      this.config.get<string>("OIDC_CLI_CLIENT_ID"),
    ].filter((id): id is string => typeof id === "string" && id.length > 0 &&
      id !== "bootstrap-pending");
    if (nativeClients.includes(clientId)) {
      try {
        if (await this.consumers.mayIssueNativeRpToken(issuer, subject,
          clientId === this.config.get<string>("OIDC_CLIENT_ID") ? "web" : "cli")) return {};
      } catch {
        // A DB outage must not fail open to a privileged RP OAuth client.
      }
      throw new ForbiddenException("RP native login denied");
    }

    const mcpResourceMode = this.config.get<string>("RP_MCP_RESOURCE_OAUTH_ENABLED");
    const mcpResourceEnabled = mcpResourceMode === "true" ||
      (mcpResourceMode === "auto" &&
       this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_ENABLED") === "true" &&
       this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_CERTIFIED") === "true");

    // This client exists only when RP initiated a tenant-bound identity
    // bootstrap. Its ZITADEL ID token is never used as an RP API credential;
    // the RP OAuth issuer creates separate per-resource opaque MCP tokens.
    if (mcpResourceEnabled) {
      try {
        if (await this.consumers.mayIssueMcpUpstreamToken(
          issuer, subject, clientId,
        )) return {};
      } catch {
        // Fail closed on any database, issuer or entitlement error.
      }
    }

    try {
      // Registered RP tenant applications are checked per-client. Unknown
      // platform/DCR clients deny rather than inheriting an RP role fallback.
      if (await this.consumers.mayIssueLegacyClientToken(issuer, subject, clientId)) return {};
    } catch {
      // No user, grant or secret details in the denied response or HTTP logs.
      throw new ForbiddenException("OIDC client access denied");
    }
    try {
      // A separately verified DCR application may obtain ZITADEL tokens only
      // through an explicit MCP token policy. In legacy mode it needs a current
      // tenant MCP entitlement. In resource-OAuth mode tenant MCP rejects every
      // ZITADEL JWT, but Admin MCP still uses this issuer, so a verified DCR
      // client is allowed only for a configured Platform Admin subject.
      // Neither path is an RP Web/CLI or tenant application grant.
      const trustedDcr = await this.mcpDcr.isTrustedMcpDcrClient(clientId);
      if (trustedDcr && !mcpResourceEnabled &&
          await this.consumers.mayIssueMcpDcrToken(issuer, subject)) return {};
      const platformAdminIds = (this.config.get<string>("PLATFORM_ADMIN_USER_IDS") ?? "")
        .split(",").map(value => value.trim()).filter(Boolean);
      if (trustedDcr && platformAdminIds.length > 0 &&
          await this.consumers.isPlatformAdminIdentity(issuer, subject, platformAdminIds)) {
        return {};
      }
    } catch {
      // Unavailable ZITADEL management or RP DB must fail closed at refresh.
    }
    throw new ForbiddenException("OIDC client access denied");
  }
}

export function verifyActionSignature(
  raw: Buffer,
  header: string,
  signingKey: string,
  now = Date.now(),
): boolean {
  const match = /^t=(\d{10}),v1=([0-9a-f]{64})$/i.exec(header.replace(/\s+/g, ""));
  if (!match || !signingKey) return false;
  const timestamp = match[1];
  if (Math.abs(now - Number(timestamp) * 1000) > 300_000) return false;
  const expected = createHmac("sha256", signingKey)
    .update(timestamp + ".").update(raw).digest();
  const received = Buffer.from(match[2], "hex");
  return received.length === expected.length && timingSafeEqual(expected, received);
}
