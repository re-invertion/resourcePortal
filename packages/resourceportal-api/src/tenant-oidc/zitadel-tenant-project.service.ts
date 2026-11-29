import { BadGatewayException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { timingSafeEqual } from "node:crypto";

type ProjectResponse = { id?: string };
type RoleResponse = Record<string, unknown>;
type GrantResponse = { userGrantId?: string };

// Only an HTTP 404 from the exact grant endpoint is a recovery signal.
// A malformed response, wrong owner, permission error or timeout is not.
export class ZitadelMemberGrantMissing extends Error {
  constructor() { super("Tracked ZITADEL member grant is missing"); }
}

@Injectable()
export class ZitadelTenantProjectService {
  constructor(private readonly config: ConfigService) {}

  get issuer(): string {
    const issuer = this.config.get<string>("OIDC_ISSUER_URL")?.replace(/\/$/, "");
    if (!issuer || !issuer.startsWith("https://")) {
      throw new ServiceUnavailableException("Secure ZITADEL OIDC issuer is not configured");
    }
    return issuer;
  }

  /** Only enable tenant OIDC after the real issuer serves an RFC-compliant
   * authorization-code flow and usable public signing keys over HTTPS.
   * This check deliberately does not pretend to authenticate a human user;
   * the full login/PKCE/revocation E2E belongs to the release certification.
   */
  async verifyIssuerSecurity(): Promise<void> {
    const issuer = this.issuer;
    const origin = new URL(issuer).origin;
    const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
    const discoveryResponse = await fetch(discoveryUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!discoveryResponse.ok) {
      throw new ServiceUnavailableException("ZITADEL issuer discovery is unavailable");
    }
    const document = await discoveryResponse.json() as {
      issuer?: string;
      jwks_uri?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      response_types_supported?: string[];
      code_challenge_methods_supported?: string[];
    };
    const sameOriginHttps = (url: string | undefined) => {
      if (!url) return false;
      try {
        const parsed = new URL(url);
        return parsed.protocol === "https:" && parsed.origin === origin &&
          parsed.username === "" && parsed.password === "" && parsed.hash === "";
      } catch { return false; }
    };
    if (document.issuer?.replace(/\/$/, "") !== issuer ||
        !sameOriginHttps(document.jwks_uri) ||
        !sameOriginHttps(document.authorization_endpoint) ||
        !sameOriginHttps(document.token_endpoint) ||
        !document.response_types_supported?.includes("code") ||
        !document.code_challenge_methods_supported?.includes("S256")) {
      throw new ServiceUnavailableException("ZITADEL OIDC issuer or PKCE metadata is invalid");
    }
    const jwksResponse = await fetch(document.jwks_uri!, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!jwksResponse.ok) {
      throw new ServiceUnavailableException("ZITADEL signing keys are unavailable");
    }
    const jwks = await jwksResponse.json() as {
      keys?: Array<{ kid?: string; kty?: string; use?: string; alg?: string }>;
    };
    if (!Array.isArray(jwks.keys) || !jwks.keys.some((key) =>
      typeof key.kid === "string" && key.kid.length > 0 &&
      ["RSA", "EC"].includes(key.kty ?? "") &&
      (key.use === undefined || key.use === "sig") &&
      key.alg !== "none")) {
      throw new ServiceUnavailableException("ZITADEL issuer has no usable signing keys");
    }
  }

  /** Native RP identities only. An org-scoped management request is not
   * proof that the returned user belongs to that organization. */
  async verifyMemberOrganization(userId: string): Promise<void> {
    const organization = this.config.get<string>("ZITADEL_ORGANIZATION_ID");
    const response = await this.request<{
      user?: { id?: string; state?: string; details?: { resourceOwner?: string } };
    }>("GET", `/management/v1/users/${encodeURIComponent(userId)}`);
    if (!organization || response.user?.id !== userId ||
        response.user.state !== "USER_STATE_ACTIVE" ||
        response.user.details?.resourceOwner !== organization) {
      throw new ServiceUnavailableException("ZITADEL member organization or active identity is not verified");
    }
  }

  async verifyMemberGrant(userId: string, grantId: string, projectId: string): Promise<void> {
    await this.readProject(projectId);
    await this.verifyMemberOrganization(userId);
    const response = await this.request<{
      userGrant?: { id?: string; userId?: string; projectId?: string; roleKeys?: string[];
        state?: string; details?: { resourceOwner?: string }; projectGrantId?: string };
    }>("GET", `/management/v1/users/${encodeURIComponent(userId)}/grants/${encodeURIComponent(grantId)}`, undefined, [], true);
    const grant = response.userGrant;
    if (grant?.id !== grantId || grant.userId !== userId || grant.projectId !== projectId ||
        grant.state !== "USER_GRANT_STATE_ACTIVE" || grant.projectGrantId ||
        grant.details?.resourceOwner !== this.config.get<string>("ZITADEL_ORGANIZATION_ID") ||
        !Array.isArray(grant.roleKeys) || grant.roleKeys.length !== 1 || grant.roleKeys[0] !== "rp.tenant.member") {
      throw new ServiceUnavailableException("ZITADEL member grant does not match this tenant project");
    }
    if (await this.findExistingMemberGrant(userId, projectId) !== grantId) {
      throw new ServiceUnavailableException("ZITADEL tenant membership grant is not uniquely verified");
    }
  }

  async createProject(tenantId: string): Promise<string> {
    const response = await this.request<ProjectResponse>("POST", "/management/v1/projects", {
      name: `rp-tenant-${tenantId}`,
      projectRoleAssertion: true,
      projectRoleCheck: true,
      hasProjectCheck: true,
      privateLabelingSetting: "PRIVATE_LABELING_SETTING_UNSPECIFIED",
    });
    if (!response.id || !/^\d+$/.test(response.id)) {
      throw new BadGatewayException("ZITADEL did not return a valid tenant project ID");
    }
    return response.id;
  }

  /**
   * Recover an already-created project after a crash between the ZITADEL
   * create response and the local database write. Never create another project
   * when the management search fails or finds multiple matching projects.
   */
  async findExistingProjectForTenant(tenantId: string): Promise<string | null> {
    const name = `rp-tenant-${tenantId}`;
    const response = await this.request<{
      result?: Array<{ id?: string; name?: string }>;
      details?: { totalResult?: string | number };
    }>("POST", "/management/v1/projects/_search", {
      query: { limit: 100 },
      queries: [{ nameQuery: { name, method: "TEXT_QUERY_METHOD_EQUALS" } }],
    });
    const matches = (response.result ?? []).filter((project) => project.name === name);
    if (matches.length > 1 || Number(response.details?.totalResult ?? matches.length) > 1) {
      throw new ServiceUnavailableException("Ambiguous existing ZITADEL tenant project; manual recovery required");
    }
    if (matches.length === 0) return null;
    const id = matches[0]?.id;
    if (!id || !/^\d+$/.test(id)) {
      throw new ServiceUnavailableException("Existing ZITADEL tenant project has an invalid identifier");
    }
    await this.readProject(id);
    return id;
  }

  async ensureMemberRole(projectId: string) {
    const roles = await this.request<{ result?: Array<{ key?: string }> }>(
      "POST",
      `/management/v1/projects/${encodeURIComponent(projectId)}/roles/_search`,
      { query: { limit: 100 } },
    );
    if (roles.result?.some((role) => role.key === "rp.tenant.member")) return;
    await this.request<RoleResponse>(
      "POST",
      `/management/v1/projects/${encodeURIComponent(projectId)}/roles`,
      { roleKey: "rp.tenant.member", displayName: "Tenant member" },
    );
  }

  /** Recover a grant created before a crash or persistence failure. ZITADEL
   * is the source of truth for upstream grants; never create a duplicate on
   * retry and never guess when multiple matching role grants are returned.
   */
  async findExistingMemberGrant(userId: string, projectId: string): Promise<string | null> {
    const response = await this.request<{
      result?: Array<{ id?: string; userId?: string; projectId?: string; roleKeys?: string[] }>;
      details?: { totalResult?: string | number };
    }>("POST", "/management/v1/users/grants/_search", {
      query: { limit: 100 },
      queries: [{ userIdQuery: { userId } }],
    });
    // Proto JSON omits empty repeated fields and the zero total, but a
    // missing details envelope or an inconsistent nonzero total is not an
    // authoritative empty search.
    const rows = response.result === undefined ? [] : response.result;
    const rawTotal = response.details?.totalResult;
    const total = rawTotal === undefined ? 0 :
      typeof rawTotal === "number" || (typeof rawTotal === "string" && /^\d+$/.test(rawTotal))
        ? Number(rawTotal) : Number.NaN;
    if (!response.details || typeof response.details !== "object" || Array.isArray(response.details) ||
        !Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 ||
        total !== rows.length || total > 100) {
      throw new ServiceUnavailableException("ZITADEL grant search is incomplete; manual recovery required");
    }
    if (rows.some(row => !row || typeof row.id !== "string" || !row.id || row.userId !== userId ||
        typeof row.projectId !== "string" || !row.projectId)) {
      throw new ServiceUnavailableException("ZITADEL grant search contains unverified entries");
    }
    const found = rows.filter(row => row.projectId === projectId);
    if (found.length > 1 || found.some(row => !Array.isArray(row.roleKeys) ||
        row.roleKeys.length !== 1 || row.roleKeys[0] !== "rp.tenant.member")) {
      throw new ServiceUnavailableException("Ambiguous existing ZITADEL tenant membership grant");
    }
    return found[0]?.id ?? null;
  }

  async assignMember(userId: string, projectId: string): Promise<string> {
    const response = await this.request<GrantResponse>(
      "POST",
      `/management/v1/users/${encodeURIComponent(userId)}/grants`,
      { projectId, roleKeys: ["rp.tenant.member"] },
    );
    if (!response.userGrantId) {
      throw new BadGatewayException("ZITADEL did not return a role assignment ID");
    }
    return response.userGrantId;
  }

  /** False means the exact upstream ID was already absent (not a successful deletion). */
  async revokeMember(userId: string, grantId: string): Promise<boolean> {
    try {
      await this.request(
        "DELETE",
        `/management/v1/users/${encodeURIComponent(userId)}/grants/${encodeURIComponent(grantId)}`,
        undefined,
        [],
        true,
      );
      return true;
    } catch (error) {
      if (error instanceof ZitadelMemberGrantMissing) return false;
      throw error;
    }
  }

  async readProject(projectId: string) {
    const response = await this.request<{
      project?: { id?: string; projectRoleCheck?: boolean; hasProjectCheck?: boolean;
        state?: string; details?: { resourceOwner?: string } };
    }>("GET", `/management/v1/projects/${encodeURIComponent(projectId)}`);
    const project = response.project;
    if (
      project?.id !== projectId ||
      project.projectRoleCheck !== true ||
      project.hasProjectCheck !== true
    ) {
      throw new ServiceUnavailableException("Tenant ZITADEL project security checks are not enabled");
    }
    if (project.state !== "PROJECT_STATE_ACTIVE" ||
        !this.config.get<string>("ZITADEL_ORGANIZATION_ID") ||
        project.details?.resourceOwner !== this.config.get<string>("ZITADEL_ORGANIZATION_ID")) {
      throw new ServiceUnavailableException("Tenant ZITADEL project organization or active state is not verified");
    }
    return project;
  }

  async deleteProject(projectId: string) {
    await this.request(
      "DELETE",
      `/management/v1/projects/${encodeURIComponent(projectId)}`,
      undefined,
      [404],
    );
  }

  /**
   * A project role covers ALL OAuth applications in a ZITADEL tenant project.
   * Never grant it to an App Consumer unless the live, configured, signed and
   * interrupting Actions V2 preaccesstoken execution actually protects tokens.
   * This is a read-only upstream proof, not a target installer or bypass.
   */
  async verifyAppConsumerActionsV2Gate(): Promise<void> {
    const targetId = this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_TARGET_ID") ?? "";
    const callback = this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL") ?? "";
    const secret = this.config.get<string>("RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY") ?? "";
    const reject = () => {
      throw new ServiceUnavailableException("App Consumer Actions V2 execution binding not verified");
    };
    if (!/^\d{1,64}$/.test(targetId) || secret.length < 32) return reject();
    let parsed: URL;
    try { parsed = new URL(callback); } catch { return reject(); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
        parsed.hash || parsed.search || !parsed.hostname ||
        parsed.pathname !== "/api/app-consumer-actions/preaccesstoken") return reject();

    const data = await this.request<{ target?: {
      id?: string; endpoint?: string; signingKey?: string;
      payloadType?: string; restWebhook?: { interruptOnError?: boolean };
    } }>("GET", `/v2/actions/targets/${targetId}`);
    const target = data.target;
    if (target?.id !== targetId || target.endpoint !== callback ||
        target.payloadType !== "PAYLOAD_TYPE_JSON" ||
        target.restWebhook?.interruptOnError !== true ||
        typeof target.signingKey !== "string") return reject();
    const received = Buffer.from(target.signingKey, "utf8");
    const expected = Buffer.from(secret, "utf8");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return reject();

    const list = await this.request<{
      pagination?: { totalResult?: number | string };
      executions?: Array<{
        condition?: { function?: { name?: string } };
        targets?: string[];
      }>;
    }>("POST", "/v2/actions/executions/search", { pagination: { limit: 100 } });
    const entries = list.executions;
    const total = Number(list.pagination?.totalResult);
    // A partial/ambiguous result must not claim that no other execution can
    // bypass or conflict with the signed client-specific authorization check.
    if (!Array.isArray(entries) || !Number.isSafeInteger(total) ||
        total !== entries.length || entries.length > 100) return reject();
    const bound = entries.filter((entry) =>
      entry.condition?.function?.name === "preaccesstoken");
    if (bound.length !== 1 || !Array.isArray(bound[0].targets) ||
        bound[0].targets.length !== 1 || bound[0].targets[0] !== targetId) return reject();
  }

  private async request<T = Record<string, unknown>>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    ignoredStatuses: number[] = [],
    reportMissingMemberGrant = false,
  ): Promise<T> {
    const base = (this.config.get<string>("ZITADEL_MANAGEMENT_URL") ?? this.issuer)
      .replace(/\/$/, "");
    const token = this.config.get<string>("ZITADEL_MANAGEMENT_TOKEN");
    const orgId = this.config.get<string>("ZITADEL_ORGANIZATION_ID");
    if (!token || !orgId) {
      throw new ServiceUnavailableException("ZITADEL management credentials are not configured");
    }
    const response = await fetch(`${base}${path}`, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "x-zitadel-orgid": orgId,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    if (reportMissingMemberGrant && response.status === 404) throw new ZitadelMemberGrantMissing();
    if (!response.ok && !ignoredStatuses.includes(response.status)) {
      throw new BadGatewayException(`ZITADEL tenant project operation failed (HTTP ${response.status})`);
    }
    if (response.status === 204) return {} as T;
    const raw = await response.text();
    if (!raw) return {} as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new BadGatewayException("ZITADEL response is not valid JSON");
    }
  }
}
