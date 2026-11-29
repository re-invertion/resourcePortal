/**
 * Isolated HTTPS ZITADEL tenant IdP integration. Never run against production.
 * Exercises real management API, RP Prisma state, tenant separation, project
 * grants, OAuth clients and revocation. Token/browser certification is separate.
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { OidcAuthService } from "../src/auth/oidc-auth.service";
import { AuthSessionService } from "../src/auth/auth-session.service";
import { EncryptionService } from "../src/security/encryption.service";
import { TenantsService } from "../src/tenants/tenants.service";
import { TenantInvitationOnboardingService } from "../src/tenants/tenant-invitation-onboarding.service";
import { invitationCallback, registerInvitedHuman, syntheticInvitation } from "./tenant-oidc-invitation-browser-e2e";
import { MembershipStatus, Prisma, PrismaClient, UserStatus } from "@prisma/client";
import type { PrismaService } from "../src/prisma/prisma.service";
import { TenantOidcService } from "../src/tenant-oidc/tenant-oidc.service";
import { TenantOidcAutoRolloutService } from "../src/tenant-oidc/tenant-oidc-auto-rollout.service";
import { ZitadelTenantProjectService } from "../src/tenant-oidc/zitadel-tenant-project.service";
import { ZitadelOAuthApplicationService } from "../src/oauth-applications/zitadel-oauth-application.service";
import { runOidcAuthorizationE2E, assertRevokedRefreshCannotAuthorizeTenant } from "./tenant-oidc-browser-e2e";
import { proveIsolatedTotpMfa } from "./tenant-oidc-totp-e2e";
import { proveUnapprovedDeviceCodeCannotIssueToken } from "./tenant-oidc-device-unapproved-e2e";
import { proveDeviceProjectGrantEnforcement } from "./tenant-oidc-device-project-grants-e2e";
import { startActionProof } from "./tenant-oidc-actions-v2-proof";
import { McpOAuthDcrService } from "../src/mcp/mcp-oauth-dcr.service";
import { AppConsumersService } from "../src/app-consumers/app-consumers.service";
import { AppConsumerActionService } from "../src/app-consumers/app-consumer-action.service";
import { McpDcrClientVerifierService } from "../src/app-consumers/mcp-dcr-client-verifier.service";

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing mandatory live E2E variable: " + name);
  return value;
}

const issuer = required("OIDC_ISSUER_URL").replace(/\/$/, "");
// This integration intentionally mutates external ZITADEL resources. Never
// accept an arbitrary live endpoint accidentally supplied from production.
if (issuer !== "https://localhost:8443" ||
    process.env.TENANT_OIDC_E2E_ISOLATED !== "true" ||
    !process.env.NODE_EXTRA_CA_CERTS) {
  throw new Error("Tenant OIDC live E2E requires isolated https://localhost:8443 and test CA");
}
const token = required("ZITADEL_MANAGEMENT_TOKEN");
const orgId = required("ZITADEL_ORGANIZATION_ID");
const api = async <T>(method: string, route: string, body?: unknown, deadline?: number): Promise<T> => {
  const response = await fetch(issuer + route, {
    method,
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "x-zitadel-orgid": orgId,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(deadline === undefined ? 20000 : Math.max(1, Math.min(20000, Math.ceil(deadline - performance.now())))),
  });
  if (!response.ok) throw new Error("Isolated ZITADEL " + route + " returned HTTP " + response.status);
  return response.json() as Promise<T>;
};
// Use the actual Nest configuration semantics (including get(key, default)).
// Ordinary login must not auto-provision this fixture; only the validated
// invitation path may create the new identity.
process.env.OIDC_AUTO_PROVISION_USERS = "false";
const config = new ConfigService();
const prisma = new PrismaClient();
const projects = new ZitadelTenantProjectService(config);
const tenants = new TenantOidcService(prisma as unknown as PrismaService, projects, config);
const autoRollout = new TenantOidcAutoRolloutService(prisma as unknown as PrismaService, tenants, config);
const clients = new ZitadelOAuthApplicationService(config);

async function createZitadelHuman(suffix: string): Promise<string> {
  const answer = await api<{ userId?: string }>("POST", "/management/v1/users/human/_import", {
    userName: "oidc-live-" + suffix,
    profile: { firstName: "Tenant", lastName: "E2E", displayName: "Tenant OIDC live E2E", preferredLanguage: "en" },
    email: { email: "oidc-live-" + suffix + "@example.test", isEmailVerified: true },
    password: "E2e!Test-" + suffix,
    passwordChangeRequired: false,
  });
  assert.match(answer.userId ?? "", /^\d+$/, "ZITADEL returned no native user subject");
  return answer.userId!;
}

/**
 * Isolated real ZITADEL DCR lost-response proof. The harness deliberately
 * retains registration-scoped credentials for an exact test-only cleanup;
 * production orphan recovery without those credentials remains unproven.
 * NEVER send this experiment to a non-local or production issuer.
 */
async function proveDroppedDcrRegistrationResponse() {
  assert.equal(issuer, "https://localhost:8443");
  assert.equal(process.env.TENANT_OIDC_E2E_ISOLATED, "true");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const originalFetch = globalThis.fetch;
  let accepted: { clientId: string; registrationToken: string } | undefined;
  const testName = "RP isolated DCR dropped response " + randomUUID();
  let ownedAppId: string | undefined;
  let registrationPosts = 0;
  // Anonymous RFC7591 registrations belong to the instance default org,
  // not necessarily the separate RP bootstrap organization.
  const defaultOrg = await api<{ org?: { id?: string } }>("GET", "/admin/v1/orgs/default");
  const dcrOrgId = defaultOrg.org?.id;
  assert.ok(dcrOrgId && /^\d+$/.test(dcrOrgId), "Missing default DCR organization ID");
  console.log("DCR inventory organization matches RP bootstrap: " + (dcrOrgId === orgId));
  const dcrApi = async <T>(route: string, body: unknown, deadline: number): Promise<T> => {
    const remaining = Math.ceil(deadline - performance.now());
    assert.ok(remaining > 0, "DCR inventory deadline exceeded");
    const response = await originalFetch(issuer + route, {
      method: "POST", redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json",
        "x-zitadel-orgid": dcrOrgId },
      body: JSON.stringify(body), signal: AbortSignal.timeout(remaining),
    });
    assert.equal(response.status, 200, "DCR management inventory HTTP failure");
    return response.json() as Promise<T>;
  };
  const readDcrInventory = async (deadline: number) => {
    const projects = await dcrApi<{ result?: Array<{ id: string; name: string }>; details?: { totalResult?: string } }>(
      "/management/v1/projects/_search", { query: { limit: 100 },
        queries: [{ nameQuery: { name: "ZITADEL DCR", method: "TEXT_QUERY_METHOD_EQUALS" } }] }, deadline);
    const matches = (projects.result ?? []).filter(project => project.name === "ZITADEL DCR");
    if (matches.length === 0 && Number(projects.details?.totalResult ?? 0) === 0) return null;
    assert.equal(matches.length, 1, "DCR project missing or ambiguous");
    assert.equal(Number(projects.details?.totalResult), 1, "DCR project inventory incomplete");
    type App = { id: string; name?: string; oidcConfig?: { clientId?: string; accessTokenType?: string } };
    const inventory: App[] = [];
    for (let page = 0; page < 20; page++) {
      const response = await dcrApi<{ result?: App[]; details?: { totalResult?: string } }>(
        "/management/v1/projects/" + encodeURIComponent(matches[0].id) + "/apps/_search",
        { query: { limit: 100, offset: page * 100 } }, deadline);
      const rows = response.result ?? [];
      // Protobuf JSON omits zero-valued scalar fields, including totalResult
      // on an empty list. Require the ListDetails envelope nevertheless.
      assert.ok(response.details && Array.isArray(rows), "Missing DCR list details");
      const total = Number(response.details.totalResult ?? 0);
      assert.ok(Number.isSafeInteger(total) && total >= 0 && rows.length <= 100,
        "Invalid DCR application inventory (rows=" + rows.length +
        ", totalPresent=" + (response.details.totalResult !== undefined) + ")");
      inventory.push(...rows);
      if (inventory.length === total) {
        assert.equal(new Set(inventory.map(app => app.id)).size, inventory.length,
          "Duplicate application in DCR inventory");
        return inventory;
      }
      assert.ok(rows.length === 100 && inventory.length < total, "Incomplete DCR application inventory");
    }
    throw new Error("DCR application inventory exceeds test bound");
  };
  let registrationHttpStatus: number | undefined;
  const registerEndpoint = issuer + "/oauth/v2/register";
  // DCR is only advertised when the isolated issuer explicitly enables it.
  // Perform a read-only discovery check; never change issuer settings here.
  const dcrDiscoveryResponse = await originalFetch(issuer + "/.well-known/openid-configuration", {
    redirect: "error", signal: AbortSignal.timeout(15000),
  });
  assert.equal(dcrDiscoveryResponse.status, 200, "Isolated issuer discovery unavailable");
  const dcrDiscovery = await dcrDiscoveryResponse.json() as { registration_endpoint?: unknown };
  if (dcrDiscovery.registration_endpoint !== registerEndpoint) {
    throw new Error("Isolated ZITADEL DCR endpoint not advertised; no registration POST sent");
  }
  const cleanupUrl = (clientId: string) => {
    assert.match(clientId, /^[a-zA-Z0-9._~-]{1,128}$/);
    return issuer + "/oauth/v2/register/" + clientId;
  };
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const requestedUrl = typeof input === "string" ? input
      : input instanceof URL ? input.href : input.url;
    if (requestedUrl !== registerEndpoint || init?.method !== "POST") {
      return originalFetch(input, init);
    }
    registrationPosts += 1;
    // The real HTTPS issuer must COMMIT and return 201 before the harness
    // simulates a network loss; a fake/stubbed upstream does not count.
    const response = await originalFetch(input, init);
    registrationHttpStatus = response.status;
    assert.equal(response.status, 201, "Isolated HTTPS ZITADEL rejected real DCR registration");
    const metadata = await response.json() as {
      client_id?: unknown; registration_access_token?: unknown;
    };
    assert.equal(typeof metadata.client_id, "string");
    assert.equal(typeof metadata.registration_access_token, "string");
    accepted = {
      clientId: metadata.client_id as string,
      registrationToken: metadata.registration_access_token as string,
    };
    throw new Error("Synthetic transport failure after actual accepted upstream POST201");
  };
  let primaryFailure: unknown;
  let cleanupFailure: unknown;
  try {
    const config = { get: (key: string) => ({
      ZITADEL_INTERNAL_URL: issuer,
      OIDC_ISSUER_URL: issuer,
      ZITADEL_MANAGEMENT_TOKEN: "unused-for-lost-response-proof",
      ZITADEL_DCR_REQUEST_TIMEOUT_MS: "10000",
      ZITADEL_DCR_REGISTRATION_TIMEOUT_MS: "30000",
    })[key as "ZITADEL_INTERNAL_URL" | "OIDC_ISSUER_URL" |
        "ZITADEL_MANAGEMENT_TOKEN" | "ZITADEL_DCR_REQUEST_TIMEOUT_MS" |
        "ZITADEL_DCR_REGISTRATION_TIMEOUT_MS"] } as ConfigService;
    let publicResult: unknown;
    try {
      await new McpOAuthDcrService(config).register({
        client_name: testName,
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        response_types: ["code"], grant_types: ["authorization_code"],
        token_endpoint_auth_method: "none",
      });
    } catch (failure) {
      publicResult = failure && typeof failure === "object" && "getResponse" in failure
        ? (failure as { getResponse: () => unknown }).getResponse() : failure;
    }
    assert.equal(registrationPosts, 1,
      "MCP DCR test never sent exactly one real registration POST");
    if (registrationHttpStatus !== 201) {
      throw new Error("Actual isolated ZITADEL DCR POST returned HTTP " +
        String(registrationHttpStatus ?? "no-response") + "; no accepted client proof");
    }
    assert.ok(accepted, "Real HTTP201 did not return valid registration metadata");
    assert.equal((publicResult as { code?: string } | undefined)?.code,
      "DCR_REGISTRATION_OUTCOME_UNCERTAIN");
    assert.ok(!JSON.stringify(publicResult).includes(accepted.registrationToken),
      "SECURITY: response exposed a registration bearer token");
    // RFC7592 GET is served from ActiveOIDCClientByID (a read projection),
    // while the accepted registration committed its write to the eventstore.
    // Do not assume projection latency is the cause of an initial 404: record
    // status-only evidence and require actual GET200 within a fixed deadline.
    // 401/403/5xx are not temporary "not yet visible" observations.
    const authHeader = { authorization: "Bearer " + accepted.registrationToken };
    const visibleDeadline = performance.now() + 15000;
    let beforeStatus = 0;
    let observationCount = 0;
    do {
      const remaining = Math.ceil(visibleDeadline - performance.now());
      assert.ok(remaining > 0, "Real DCR orphan visibility deadline exceeded");
      const before = await originalFetch(cleanupUrl(accepted.clientId), {
        method: "GET", headers: authHeader, redirect: "error",
        signal: AbortSignal.timeout(remaining),
      });
      beforeStatus = before.status;
      observationCount++;
      await before.body?.cancel();
      assert.ok(beforeStatus === 200 || beforeStatus === 404,
        "Real DCR orphan visibility returned unexpected HTTP " + beforeStatus);
      if (beforeStatus === 200) break;
      if (performance.now() >= visibleDeadline) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (performance.now() < visibleDeadline);
    assert.equal(beforeStatus, 200,
      "Real DCR orphan not independently observable (HTTP " + beforeStatus +
      ", observations=" + observationCount + ")");
    console.log("PASS: real HTTPS ZITADEL POST201 then simulated lost response => RP uncertain, one POST, read-only orphan GET200 (#213); observations=" + observationCount);
  } catch (failure) {
    primaryFailure = failure;
  } finally {
    globalThis.fetch = originalFetch;
    if (accepted) {
      try {
      // Capture the independent management identity before deleting it.
      // Do not infer ownership from a missing or incomplete inventory.
      const inventoryDeadline = performance.now() + 15000;
      let inventory = await readDcrInventory(inventoryDeadline);
      while ((!inventory || !inventory.some(app => app.oidcConfig?.clientId === accepted!.clientId)) &&
          performance.now() < inventoryDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        inventory = await readDcrInventory(inventoryDeadline);
      }
      assert.ok(inventory, "Default organization DCR project not visible");
      const owned = inventory.filter(app => app.oidcConfig?.clientId === accepted!.clientId);
      assert.equal(owned.length, 1, "Exact DCR app not independently observable before cleanup");
      assert.ok(owned[0].id && owned[0].name?.startsWith(testName + " ("), "DCR app ownership mismatch");
      ownedAppId = owned[0].id;
      // Only this disposable CI-owned client, identified by its exact
      // returned URI-safe ID, may be deleted using its scoped DCR bearer.
      const authHeader = { authorization: "Bearer " + accepted.registrationToken };
      const deleted = await originalFetch(cleanupUrl(accepted.clientId), {
        method: "DELETE", headers: authHeader, redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(deleted.status, 204, "Real test DCR client cleanup was not acknowledged");
      // v4.17.0 RemoveDynamicOIDCClient commits ApplicationRemoved to the
      // eventstore; RFC7592 GET reads ActiveOIDCClientByID and accepts the
      // projected token hash without a write-model lookup on a hash match.
      // A 204 therefore does not establish that the read model has converged.
      // Require BOTH RFC7592 absence and independent management inventory.
      const deadline = performance.now() + 15000;
      let afterStatus = 0;
      let remainingApps = -1;
      do {
        const after = await originalFetch(cleanupUrl(accepted.clientId), {
          method: "GET", headers: authHeader, redirect: "error",
          signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
        });
        afterStatus = after.status;
        await after.body?.cancel();
        assert.ok([200, 401, 403, 404].includes(afterStatus),
          "Unexpected RFC7592 cleanup read status: " + afterStatus);
        const inventory = await readDcrInventory(deadline);
        assert.ok(inventory, "DCR project disappeared during cleanup verification");
        remainingApps = inventory.filter(app => app.id === ownedAppId ||
          app.oidcConfig?.clientId === accepted!.clientId ||
          app.name?.startsWith(testName + " (")).length;
        if (afterStatus === 404 && remainingApps === 0) break;
        if (performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      } while (performance.now() < deadline);
      assert.equal(afterStatus, 404, "SECURITY: RFC7592 client not absent after bounded cleanup");
      assert.equal(remainingApps, 0, "SECURITY: DCR application remains in management inventory");
      console.log("PASS: exact DCR DELETE204, RFC7592 GET404 and independent management inventory absent (#213)");
      } catch (failure) {
        cleanupFailure = failure;
      }
    }
  }
  // An unsuccessful proof must not be replaced by a secondary cleanup
  // exception. Conversely, a failed exact-client cleanup must never be
  // discarded just because an earlier assertion also failed.
  if (primaryFailure !== undefined && cleanupFailure !== undefined) {
    throw new AggregateError([primaryFailure, cleanupFailure],
      "DCR scenario failed and exact-client cleanup could not be verified");
  }
  if (cleanupFailure !== undefined) {
    throw cleanupFailure instanceof Error ? cleanupFailure : new Error("DCR cleanup failed");
  }
  if (primaryFailure !== undefined) {
    throw primaryFailure instanceof Error ? primaryFailure : new Error("DCR scenario failed");
  }

  // The lost-response proof deliberately never enters RP's compatibility
  // update. Also test the *real success path*, because anonymous clients are
  // created in the instance default organization, which can differ from RP's
  // bootstrap organization. This entire fixture is disposable GitHub CI.
  const positiveName = "RP isolated DCR JWT compatibility " + randomUUID();
  const positiveConfig = { get: (key: string) => ({
    ZITADEL_INTERNAL_URL: issuer,
    OIDC_ISSUER_URL: issuer,
    ZITADEL_MANAGEMENT_TOKEN: token,
    ZITADEL_DCR_REQUEST_TIMEOUT_MS: "10000",
    ZITADEL_DCR_REGISTRATION_TIMEOUT_MS: "30000",
  })[key as "ZITADEL_INTERNAL_URL" | "OIDC_ISSUER_URL" |
      "ZITADEL_MANAGEMENT_TOKEN" | "ZITADEL_DCR_REQUEST_TIMEOUT_MS" |
      "ZITADEL_DCR_REGISTRATION_TIMEOUT_MS"] } as ConfigService;
  let positive: { clientId: string; registrationToken: string } | undefined;
  let compatibilityFailure: unknown;
  let compatibilityCleanupFailure: unknown;
  try {
    const response = await new McpOAuthDcrService(positiveConfig).register({
      client_name: positiveName,
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      response_types: ["code"], grant_types: ["authorization_code"],
      token_endpoint_auth_method: "none",
    });
    assert.equal(response.status, 201, "Real ZITADEL DCR compatibility registration failed");
    const body = JSON.parse(response.body) as {
      client_id?: string; registration_access_token?: string;
    };
    assert.match(body.client_id ?? "", /^[a-zA-Z0-9._~-]{1,128}$/);
    assert.ok(body.registration_access_token, "Missing scoped DCR registration bearer");
    positive = { clientId: body.client_id!, registrationToken: body.registration_access_token };
    const inventoryDeadline = performance.now() + 15000;
    let app: { id: string; oidcConfig?: { clientId?: string; accessTokenType?: string } } | undefined;
    do {
      const inventory = await readDcrInventory(inventoryDeadline);
      const found = inventory?.filter(item =>
        item.oidcConfig?.clientId === positive!.clientId &&
        item.name?.startsWith(positiveName + " (")) ?? [];
      assert.ok(found.length <= 1, "Ambiguous real DCR compatibility application");
      app = found[0];
      if (app?.oidcConfig?.accessTokenType === "OIDC_TOKEN_TYPE_JWT") break;
      if (performance.now() < inventoryDeadline) await new Promise(resolve => setTimeout(resolve, 100));
    } while (performance.now() < inventoryDeadline);
    assert.ok(app, "Real JWT-compatible DCR application missing from management inventory");
    assert.equal(app.oidcConfig?.accessTokenType, "OIDC_TOKEN_TYPE_JWT",
      "Real DCR client did not persist the JWT access-token setting");
    console.log("PASS: real HTTPS ZITADEL DCR success through RP JWT compatibility, independent JWT management readback (#213)");
    // #442: the actual production Action verifier must recognize this very
    // DCR client (with the ChatGPT callback) only after a complete,
    // unambiguous ZITADEL inventory proof. This is the disposable isolated
    // issuer, not a live ChatGPT user or a production authorization.
    const verifier = new McpDcrClientVerifierService(positiveConfig);
    assert.equal(await verifier.isTrustedChatGptClient(positive.clientId), true,
      "Real ChatGPT DCR client was rejected by the production trust verifier");
    assert.equal(await verifier.isTrustedChatGptClient("unregistered-" + randomUUID()), false,
      "Unregistered ChatGPT OAuth client incorrectly trusted by production verifier");
    console.log("PASS: real HTTPS ZITADEL ChatGPT DCR trust verifier accepts registered exact client and denies unregistered client (#442)");
  } catch (failure) {
    compatibilityFailure = failure;
  } finally {
    if (positive) {
      try {
        const header = { authorization: "Bearer " + positive.registrationToken };
        const deleted = await originalFetch(cleanupUrl(positive.clientId), {
          method: "DELETE", headers: header, redirect: "error", signal: AbortSignal.timeout(15000),
        });
        assert.equal(deleted.status, 204, "Real DCR compatibility test client cleanup unacknowledged");
        const deadline = performance.now() + 15000;
        let status = 0;
        let remaining = -1;
        do {
          const read = await originalFetch(cleanupUrl(positive.clientId), {
            method: "GET", headers: header, redirect: "error",
            signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
          });
          status = read.status;
          void read.body?.cancel().catch(() => undefined);
          assert.ok([200, 401, 403, 404].includes(status),
            "Unexpected DCR compatibility cleanup verification status: " + status);
          const inventory = await readDcrInventory(deadline);
          assert.ok(inventory, "DCR project disappeared while verifying compatibility cleanup");
          remaining = inventory.filter(app =>
            app.oidcConfig?.clientId === positive!.clientId ||
            app.name?.startsWith(positiveName + " (")).length;
          if (status === 404 && remaining === 0) break;
          if (performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
        } while (performance.now() < deadline);
        assert.equal(status, 404, "Real DCR compatibility client still accessible after deletion");
        assert.equal(remaining, 0, "Real DCR compatibility application still present after deletion");
        console.log("PASS: exact successful DCR client removed; GET404 and independent inventory absent (#213)");
        // #442: a revoked DCR client must lose its authorization eligibility.
        // Test the same production exact-client verifier, using the isolated
        // ZITADEL project's completed inventory projection, not mocks.
        const verifier = new McpDcrClientVerifierService(positiveConfig);
        assert.equal(await verifier.isTrustedChatGptClient(positive.clientId), false,
          "Deleted ZITADEL DCR client remained trusted for MCP issuance");
        console.log("PASS: real HTTPS ZITADEL removed DCR client is no longer eligible for ChatGPT token issuance (#442)");
      } catch (failure) {
        compatibilityCleanupFailure = failure;
      }
    }
  }
  if (compatibilityFailure !== undefined && compatibilityCleanupFailure !== undefined) {
    throw new AggregateError([compatibilityFailure, compatibilityCleanupFailure],
      "DCR compatibility failed and test-client cleanup could not be verified");
  }
  if (compatibilityCleanupFailure !== undefined) {
    throw compatibilityCleanupFailure instanceof Error ? compatibilityCleanupFailure :
      new Error("DCR compatibility cleanup failed");
  }
  if (compatibilityFailure !== undefined) {
    throw compatibilityFailure instanceof Error ? compatibilityFailure :
      new Error("DCR compatibility registration failed");
  }
}

async function main() {
  const discovery = await (await fetch(issuer + "/.well-known/openid-configuration")).json() as {
    issuer?: string; jwks_uri?: string; authorization_endpoint?: string; token_endpoint?: string;
  };
  assert.equal(discovery.issuer, issuer, "Issuer must match the live HTTPS discovery document");
  assert.ok(discovery.token_endpoint, "ZITADEL discovery did not provide the token endpoint");
  const jwksUri = discovery.jwks_uri;
  if (!jwksUri?.startsWith(issuer)) {
    throw new Error("JWT keys must belong to actual HTTPS issuer");
  }
  const keys = await (await fetch(jwksUri)).json() as { keys?: unknown[] };
  assert.ok((keys.keys?.length ?? 0) > 0, "Actual HTTPS issuer did not advertise JWKS");

  const suffix = randomUUID().slice(0, 12);
  const userAId = await createZitadelHuman(suffix + "-a");
  const userBId = await createZitadelHuman(suffix + "-b");
  const [userA, userB] = await Promise.all([
    prisma.user.create({ data: {
      email: "oidc-live-" + suffix + "-a@rp.invalid", displayName: "RP E2E A", status: UserStatus.Active,
      identities: { create: { providerType: "zitadel", issuer, externalSubject: userAId } },
    } }),
    prisma.user.create({ data: {
      email: "oidc-live-" + suffix + "-b@rp.invalid", displayName: "RP E2E B", status: UserStatus.Active,
      identities: { create: { providerType: "zitadel", issuer, externalSubject: userBId } },
    } }),
  ]);
  const [tenantA, tenantB] = await Promise.all([
    prisma.tenant.create({ data: {
      name: "oidc-live-" + suffix + "-a", displayName: "Isolated A",
      contactEmail: "a@rp.invalid", memberships: {
        create: [{ userId: userA.id, createdBy: userA.id, status: MembershipStatus.Active }],
      },
    } }),
    prisma.tenant.create({ data: {
      name: "oidc-live-" + suffix + "-b", displayName: "Isolated B",
      contactEmail: "b@rp.invalid", memberships: {
        create: [{ userId: userB.id, createdBy: userB.id, status: MembershipStatus.Active }],
      },
    } }),
  ]);
  const ownedApps: Array<{ id: string; projectId: string }> = [];
  const createdTenants = [tenantA.id, tenantB.id];
  try {
    // Preserve the legacy RP member path before the exact-client gate is
    // certified. A role-free/sso-only member must NOT receive a project-wide
    // grant merely because it can authenticate through ZITADEL.
    await prisma.permission.upsert({
      where: { id: "*" }, create: { id: "*" }, update: {},
    });
    await prisma.role.upsert({
      where: { id: "tenant-owner" },
      create: { id: "tenant-owner", name: "Tenant Owner", permissions: ["*"] },
      update: {},
    });
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: "tenant-owner", permissionId: "*" } },
      create: { roleId: "tenant-owner", permissionId: "*" }, update: {},
    });
    const legacyMembers = await Promise.all([
      prisma.tenantMembership.findUniqueOrThrow({
        where: { userId_tenantId: { userId: userA.id, tenantId: tenantA.id } },
        select: { id: true },
      }),
      prisma.tenantMembership.findUniqueOrThrow({
        where: { userId_tenantId: { userId: userB.id, tenantId: tenantB.id } },
        select: { id: true },
      }),
    ]);
    await prisma.membershipRole.createMany({
      data: legacyMembers.map(({ id }) => ({ membershipId: id, roleId: "tenant-owner" })),
      skipDuplicates: true,
    });
    process.env.TENANT_OIDC_AUTO_ROLLOUT = "true";
    // Prove the same zero-touch activation mode used by the real installer.
    process.env.TENANT_OIDC_ACTIVATION_ALLOWED = "auto";
    const initialAutoRollout = await autoRollout.reconcile();
    assert.notEqual(initialAutoRollout.state, "blocked-inbound-federation",
      "Test RP users unexpectedly require incoming federation");
    const [providerA, providerB] = await Promise.all([
      tenants.get(tenantA.id), tenants.get(tenantB.id),
    ]);
    assert.equal(providerA.status, "Active", "Automatic tenant A activation failed");
    assert.equal(providerB.status, "Active", "Automatic tenant B activation failed");
    assert.ok(typeof initialAutoRollout.prepared === "number" && initialAutoRollout.prepared >= 2,
      "Automatic migration did not prepare both tenants");
    assert.equal(initialAutoRollout.state, "active", "One-click rollout did not activate tenants");
    assert.ok(initialAutoRollout.activated >= 2, "One-click rollout did not activate both tenants");
    assert.equal(providerA.enabled, true, "Tenant A must auto-activate after preflight");
    assert.equal(providerB.enabled, true, "Tenant B must auto-activate after preflight");
    assert.deepEqual(await autoRollout.readiness(), { status: "ready" });
    assert.notEqual(providerA.projectId, providerB.projectId, "Tenants share ZITADEL project");
    assert.equal(providerA.issuer, issuer);
    assert.equal(providerB.issuer, issuer);
    const projectA = String(providerA.projectId);
    const projectB = String(providerB.projectId);
    for (const project of [projectA, projectB]) {
      const state = await projects.readProject(project);
      assert.equal(state.hasProjectCheck, true);
      assert.equal(state.projectRoleCheck, true);
    }

    const rowA = await prisma.tenantOidcGrant.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId: tenantA.id, userId: userA.id } },
    });
    const rowB = await prisma.tenantOidcGrant.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId: tenantB.id, userId: userB.id } },
    });
    assert.notEqual(rowA.zitadelGrantId, rowB.zitadelGrantId);
    assert.equal(rowA.zitadelUserId, userAId);
    assert.equal(rowB.zitadelUserId, userBId);

    const [remoteA, remoteB] = await Promise.all([
      api<{ userGrant: { projectId: string; userId: string; roleKeys: string[] } }>(
        "GET", "/management/v1/users/" + userAId + "/grants/" + rowA.zitadelGrantId),
      api<{ userGrant: { projectId: string; userId: string; roleKeys: string[] } }>(
        "GET", "/management/v1/users/" + userBId + "/grants/" + rowB.zitadelGrantId),
    ]);
    assert.equal(remoteA.userGrant.projectId, projectA);
    assert.equal(remoteA.userGrant.userId, userAId);
    assert.ok(remoteA.userGrant.roleKeys.includes("rp.tenant.member"));
    assert.equal(remoteB.userGrant.projectId, projectB);
    assert.equal(remoteB.userGrant.userId, userBId);
    assert.ok(remoteB.userGrant.roleKeys.includes("rp.tenant.member"));
    const list = await api<{ result?: Array<{ userId?: string; projectId?: string }> }>(
      "POST", "/management/v1/users/grants/_search", { query: { limit: 100 } },
    );
    assert.ok(!list.result?.some(g => g.userId === userAId && g.projectId === projectB),
      "Tenant A user has a role grant in Tenant B project");
    assert.ok(!list.result?.some(g => g.userId === userBId && g.projectId === projectA),
      "Tenant B user has a role grant in Tenant A project");

    // Tenant OIDC is active *without* manually invoking activate().
    const active = await tenants.get(tenantA.id);
    assert.equal(active.enabled, true);
    const web = await clients.provision({
      name: "Isolated Web " + suffix, type: "Web",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
      postLogoutRedirectUris: ["https://localhost:8443/logout"],
    }, projectA);
    assert.ok(web.clientId && web.clientSecret, "Confidential Web client missing its credentials");
    ownedApps.push({ id: web.applicationId, projectId: projectA });
    const liveLogin = await runOidcAuthorizationE2E({
      issuer, projectId: projectA, foreignProjectId: projectB, clientId: web.clientId,
      clientSecret: web.clientSecret, userId: userAId,
      userName: "oidc-live-" + suffix + "-a", password: "E2e!Test-" + suffix + "-a",
      assertCodeReplayDenied: true,
    });
    // #498: prove repeated *fresh* confidential Web authorization requests,
    // distinct codes/states and separate successful token exchanges. A 200
    // discovery response or one successful browser redirect is insufficient.
    for (let replay = 0; replay < 2; replay += 1) {
      await runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: web.clientId, clientSecret: web.clientSecret,
        userId: userAId, userName: "oidc-live-" + suffix + "-a",
        password: "E2e!Test-" + suffix + "-a",
      });
    }
    console.log("PASS: three fresh confidential Web PKCE code exchanges and signed tokens on tenant A (#498)");
    const spa = await clients.provision({
      name: "Isolated SPA " + suffix, type: "SPA",
      redirectUris: ["https://localhost:8443/callback"],
      postLogoutRedirectUris: [],
    }, projectA);
    assert.ok(spa.clientId && !spa.clientSecret, "SPA must not be given confidential credentials");
    ownedApps.push({ id: spa.applicationId, projectId: projectA });

    // #286: previous HTTPS evidence exercised confidential Web PKCE only.
    // Prove a real public Native/CLI app can complete an interactive code
    // flow, signed token verification and live refresh with NO client secret.
    // This is the disposable test issuer, not migration of a user account.
    const nativeCli = await clients.provision({
      name: "Isolated Native CLI " + suffix, type: "Native",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
      postLogoutRedirectUris: ["https://localhost:8443/logout"],
    }, projectA);
    assert.ok(nativeCli.clientId && !nativeCli.clientSecret,
      "Public Native/CLI OAuth client must not receive a client secret");
    ownedApps.push({ id: nativeCli.applicationId, projectId: projectA });
    await runOidcAuthorizationE2E({
      issuer, projectId: projectA, foreignProjectId: projectB,
      clientId: nativeCli.clientId, clientSecret: "",
      userId: userAId, userName: "oidc-live-" + suffix + "-a",
      password: "E2e!Test-" + suffix + "-a", skipLogout: true,
      assertCodeReplayDenied: true,
    });
    console.log("PASS: isolated Native/CLI public PKCE S256, real browser callback, signed tenant JWT, refresh, code replay denied (no client secret)");

    // RFC 8628 device authorization is distinct from the browser PKCE flow.
    // Create an actual disposable Device Code client under the tenant A
    // project, which requires project role checks. Its request MUST remain
    // pending until a user explicitly consents; unauthenticated reads need
    // session.read. This does NOT certify signed-in Login V2 consent/grants.
    const testDevice = await api<{ appId?: string; clientId?: string }>(
      "POST", "/management/v1/projects/" + encodeURIComponent(projectA) + "/apps/oidc", {
        name: "Isolated Security Device " + suffix,
        redirectUris: [],
        responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
        grantTypes: ["OIDC_GRANT_TYPE_DEVICE_CODE"],
        appType: "OIDC_APP_TYPE_NATIVE",
        authMethodType: "OIDC_AUTH_METHOD_TYPE_NONE",
        postLogoutRedirectUris: [],
        version: "OIDC_VERSION_1_0",
        devMode: false,
        accessTokenType: "OIDC_TOKEN_TYPE_JWT",
        idTokenUserinfoAssertion: true,
      },
    );
    assert.ok(testDevice.appId && testDevice.clientId,
      "Isolated real Device Authorization client creation failed");
    ownedApps.push({ id: testDevice.appId, projectId: projectA });
    await proveUnapprovedDeviceCodeCannotIssueToken({ clientId: testDevice.clientId });
    // Direct Device Authorization API P1 check (not a Login V2 UI check):
    // privileged synthetic Login Client requests must reject user B's absent
    // tenant A project grant, but accept user A's *actual* tenant A grant with
    // the same client/session.link and signed JWT positive control.
    await proveDeviceProjectGrantEnforcement({
      api, clientId: testDevice.clientId,
      allowed: {
        userId: userAId, loginName: "oidc-live-" + suffix + "-a",
        password: "E2e!Test-" + suffix + "-a",
      },
      denied: {
        userId: userBId, loginName: "oidc-live-" + suffix + "-b",
        password: "E2e!Test-" + suffix + "-b",
      },
    });


    // SECURITY PROOF (#398): same ZITADEL project, two distinct OAuth client
    // IDs, and a separate project/user. No real RP App User grant is created.
    // A real V2 preaccesstoken webhook must DENY the revoked client's refresh,
    // but never deny the still-allowed first client or foreign tenant.
    const secondWeb = await clients.provision({
      name: "Client-scoped Web " + suffix, type: "Web",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
      postLogoutRedirectUris: ["https://localhost:8443/logout"],
    }, projectA);
    assert.ok(secondWeb.clientId && secondWeb.clientSecret);
    ownedApps.push({ id: secondWeb.applicationId, projectId: projectA });
    const foreignWeb = await clients.provision({
      name: "Separate tenant Web " + suffix, type: "Web",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
      postLogoutRedirectUris: ["https://localhost:8443/logout"],
    }, projectB);
    assert.ok(foreignWeb.clientId && foreignWeb.clientSecret);
    ownedApps.push({ id: foreignWeb.applicationId, projectId: projectB });
    const foreignDeniedWeb = await clients.provision({
      name: "Second tenant scoped Web " + suffix, type: "Web",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
      postLogoutRedirectUris: ["https://localhost:8443/logout"],
    }, projectB);
    assert.ok(foreignDeniedWeb.clientId && foreignDeniedWeb.clientSecret);
    ownedApps.push({ id: foreignDeniedWeb.applicationId, projectId: projectB });

    const gate = await startActionProof({ api, issuer, testUserId: userAId, testProjectId: projectA });
    try {
      // Do not use the initial login's refresh token here: it has already
      // completed RP-initiated logout in the pre-existing E2E.
      const separateAllowed = await runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: web.clientId, clientSecret: web.clientSecret,
        userId: userAId, userName: "oidc-live-" + suffix + "-a",
        password: "E2e!Test-" + suffix + "-a", skipLogout: true,
      });
      const scoped = await runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: secondWeb.clientId, clientSecret: secondWeb.clientSecret,
        userId: userAId, userName: "oidc-live-" + suffix + "-a",
        password: "E2e!Test-" + suffix + "-a", skipLogout: true,
      });
      assert.ok(gate.events().some(e => e.userId === userAId && e.clientId === secondWeb.clientId &&
        e.decision === "allow"), "ZITADEL did not expose exact client_id at token issuance");
      gate.denyClient(secondWeb.clientId);
      const before = gate.events().length;
      const deniedRefresh = await fetch(discovery.token_endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Basic " + Buffer.from(
            secondWeb.clientId + ":" + secondWeb.clientSecret,
          ).toString("base64"),
        },
        body: new URLSearchParams({
          grant_type: "refresh_token", refresh_token: scoped.refreshToken,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      assert.ok(!deniedRefresh.ok,
        "SECURITY: ZITADEL reissued an access token after exact OAuth client was denied");
      assert.ok(gate.events().slice(before).some(e =>
        e.userId === userAId && e.clientId === secondWeb.clientId && e.decision === "deny"),
      "SECURITY: denied refresh did not trigger a client-aware preaccesstoken callback");

      // The original (different) OAuth client in the SAME ZITADEL project must
      // continue working, with no project-wide authorization regression.
      // Do not mistake events from its earlier code exchange/first refresh
      // for proof that THIS allowed refresh traversed the signed Action.
      const beforeAllowedRefresh = gate.events().length;
      const allowedRefresh = await fetch(discovery.token_endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Basic " + Buffer.from(web.clientId + ":" + web.clientSecret).toString("base64"),
        },
        body: new URLSearchParams({
          grant_type: "refresh_token", refresh_token: separateAllowed.refreshToken,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      assert.equal(allowedRefresh.status, 200,
        "Revoking client B unexpectedly revoked separate client A in same project");
      const rotated = await allowedRefresh.json() as {
        access_token?: string; refresh_token?: string;
      };
      assert.ok(rotated.access_token, "Allowed client refresh returned no access token");
      separateAllowed.refreshToken = rotated.refresh_token ?? separateAllowed.refreshToken;
      assert.ok(gate.events().slice(beforeAllowedRefresh).some(e =>
        e.userId === userAId && e.clientId === web.clientId && e.decision === "allow"),
      "Allowed client refresh did not invoke the signed Action for that refresh request");

      await runOidcAuthorizationE2E({
        issuer, projectId: projectB, foreignProjectId: projectA,
        clientId: foreignWeb.clientId, clientSecret: foreignWeb.clientSecret,
        userId: userBId, userName: "oidc-live-" + suffix + "-b",
        password: "E2e!Test-" + suffix + "-b",
      });
      assert.ok(gate.events().some(e => e.userId === userBId &&
        e.clientId === foreignWeb.clientId && e.decision === "allow"),
      "Foreign tenant OIDC token issuer stopped working");
      console.log("PASS: isolated signed Action V2 exact-client refresh denial, " +
        "same-project allow and independent-tenant allow");
    } finally {
      await gate.close();
    }

    // Unified #430 test: one member and grant rows, four real ZITADEL
    // OAuth client IDs in two separate tenant projects, signed Actions V2
    // preaccesstoken on real OAuth refresh. Unlike the preceding #404 proof,
    // authorization decisions come from the production Prisma-backed service.
    const consumerService = new AppConsumersService(prisma as unknown as PrismaService);
    const members = await Promise.all([
      prisma.tenantMembership.findUniqueOrThrow({
        where: { userId_tenantId: { userId: userA.id, tenantId: tenantA.id } },
      }),
      prisma.tenantMembership.findUniqueOrThrow({
        where: { userId_tenantId: { userId: userB.id, tenantId: tenantB.id } },
      }),
    ]);
    const apps = await Promise.all([
      { remote: web, tenantId: tenantA.id, projectId: projectA, actorId: userA.id, name: "Consumer A allowed" },
      { remote: secondWeb, tenantId: tenantA.id, projectId: projectA, actorId: userA.id, name: "Consumer A denied" },
      { remote: foreignWeb, tenantId: tenantB.id, projectId: projectB, actorId: userB.id, name: "Consumer B allowed" },
      { remote: foreignDeniedWeb, tenantId: tenantB.id, projectId: projectB, actorId: userB.id, name: "Consumer B denied" },
    ].map(({ remote, tenantId, projectId, actorId, name }) =>
      prisma.oAuthApplication.create({ data: {
        tenantId, name, type: "Web",
        redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
        postLogoutRedirectUris: ["https://localhost:8443/logout"],
        zitadelApplicationId: remote.applicationId,
        zitadelProjectId: projectId, clientId: remote.clientId,
        createdBy: actorId, updatedBy: actorId,
      } }),
    ));
    // Obtain refresh tokens while these are still ordinary tenant members.
    // Once the exact-client gate is bound, these ungranted clients are denied
    // even though a valid refresh token was obtained before policy activation.
    const denyAToken = await runOidcAuthorizationE2E({
      issuer, projectId: projectA, foreignProjectId: projectB,
      clientId: secondWeb.clientId, clientSecret: secondWeb.clientSecret,
      userId: userAId, userName: "oidc-live-" + suffix + "-a",
      password: "E2e!Test-" + suffix + "-a", skipLogout: true,
    });
    const denyBToken = await runOidcAuthorizationE2E({
      issuer, projectId: projectB, foreignProjectId: projectA,
      clientId: foreignDeniedWeb.clientId, clientSecret: foreignDeniedWeb.clientSecret,
      userId: userBId, userName: "oidc-live-" + suffix + "-b",
      password: "E2e!Test-" + suffix + "-b", skipLogout: true,
    });

    // #430: a person is not an App User account category. Authorize existing
    // tenant members independently from their RP management roles.
    await prisma.role.upsert({
      where: { id: "sso-login" },
      create: { id: "sso-login", name: "SSO Login (no ResourcePortal permissions)", permissions: [] },
      update: {},
    });
    await prisma.membershipRole.createMany({
      data: members.map(member => ({ membershipId: member.id, roleId: "sso-login" })),
      skipDuplicates: true,
    });
    const nativeWeb = await prisma.tenantNativeAppGrant.create({ data: {
      membershipId: members[0].id, tenantId: tenantA.id, clientKey: "web",
      createdBy: userA.id, updatedBy: userA.id,
    } });
    assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userAId, "web"), true);
    assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userAId, "cli"), false);
    await prisma.tenantNativeAppGrant.update({
      where: { id: nativeWeb.id }, data: { enabled: false, updatedBy: userA.id },
    });
    assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userAId, "web"), false);
    const grantedA = await prisma.tenantAppClientGrant.create({ data: {
      membershipId: members[0].id, tenantId: tenantA.id,
      oauthApplicationId: apps[0].id, createdBy: userA.id, updatedBy: userA.id,
    } });
    await prisma.tenantAppClientGrant.create({ data: {
      membershipId: members[1].id, tenantId: tenantB.id,
      oauthApplicationId: apps[2].id, createdBy: userB.id, updatedBy: userB.id,
    } });

    // Matrix: A can use only tenant-A client 1, B only tenant-B client 1.
    // All other 6 subject/client combinations must fail closed. No test-only
    // grant matrix substitutes for these actual persisted records.
    for (const [subject, allowedClient] of [
      [userAId, web.clientId],
      [userBId, foreignWeb.clientId],
    ] as const) {
      for (const client of [web, secondWeb, foreignWeb, foreignDeniedWeb]) {
        assert.equal(
          await consumerService.mayIssueClientToken(issuer, subject, client.clientId),
          client.clientId === allowedClient,
          "SECURITY: isolated unified SSO exact subject/client/tenant grant mismatch",
        );
      }
    }
    assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userAId, "web"), false);
    assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userBId, "web"), false);

    // Create an identity-only client on the actual bootstrap project, not
    // on a tenant project. Default and owner organizations must differ.
    const defaultOrg = await api<{ org?: { id?: string } }>("GET", "/admin/v1/orgs/default");
    assert.ok(defaultOrg.org?.id && defaultOrg.org.id !== orgId, "Invitation regression requires distinct organizations");
    const inviteClient = await api<{ appId?: string; clientId?: string; clientSecret?: string }>(
      "POST", "/management/v1/projects/" + encodeURIComponent(required("ZITADEL_PROJECT_ID")) + "/apps/oidc", {
        name: "rp537-identity-only-" + suffix,
        redirectUris: [invitationCallback],
        responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
        grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
        appType: "OIDC_APP_TYPE_WEB", authMethodType: "OIDC_AUTH_METHOD_TYPE_BASIC",
        // Match the installer invitation client. ZITADEL v4.19.5 invokes
        // PreAccessTokenCreation from createJWT, not opaque bearer issuance.
        version: "OIDC_VERSION_1_0", devMode: false,
        accessTokenType: "OIDC_TOKEN_TYPE_JWT", idTokenUserinfoAssertion: true,
      });
    assert.ok(inviteClient.appId && inviteClient.clientId && inviteClient.clientSecret,
      "Isolated invitation client was not provisioned");
    const inviteReadback = await api<{ app?: { id?: string; oidcConfig?: {
      clientId?: string; accessTokenType?: string;
    } } }>("GET", "/management/v1/projects/" + encodeURIComponent(required("ZITADEL_PROJECT_ID")) +
      "/apps/" + encodeURIComponent(inviteClient.appId));
    assert.equal(inviteReadback.app?.id, inviteClient.appId, "Invitation app readback ID mismatch");
    assert.equal(inviteReadback.app?.oidcConfig?.clientId, inviteClient.clientId, "Invitation client readback mismatch");
    assert.equal(inviteReadback.app?.oidcConfig?.accessTokenType, "OIDC_TOKEN_TYPE_JWT",
      "Invitation fixture must exercise the signed preaccesstoken hook");
    const smtp = await api<{ id?: string }>("POST", "/admin/v1/email/smtp", {
      senderAddress: "no-reply@example.test", senderName: "RP isolated invitation",
      host: "127.0.0.1:1025", tls: false, none: {},
    });
    assert.ok(smtp.id, "Isolated SMTP provider was not created");
    await api("POST", "/admin/v1/email/" + encodeURIComponent(smtp.id) + "/_activate", {});
    Object.assign(process.env, {
      RP_INVITATION_ONBOARDING_ENABLED: "true",
      OIDC_INVITATION_CLIENT_ID: inviteClient.clientId,
      OIDC_INVITATION_CLIENT_SECRET: inviteClient.clientSecret,
      OIDC_INVITATION_REDIRECT_URI: invitationCallback,
    });
    // Actual isolated Web, CLI and MCP upstream clients, on the same bootstrap
    // project as the identity-only application. Their exact IDs drive the
    // production Action branches; the MCP fixture is bound to a real DB tenant.
    const bootstrapProject = required("ZITADEL_PROJECT_ID");
    const deniedPlatformClient = async (label: string, type: "Web" | "Native") => {
      const client = await clients.provision({
        name: "rp537-negative-" + label + "-" + suffix, type,
        redirectUris: ["http://127.0.0.1:8765/oidc/callback"],
        postLogoutRedirectUris: [],
      }, bootstrapProject);
      assert.ok(client.clientId);
      ownedApps.push({ id: client.applicationId, projectId: bootstrapProject });
      return client;
    };
    const deniedNativeWeb = await deniedPlatformClient("web", "Web");
    const deniedNativeCli = await deniedPlatformClient("cli", "Native");
    const deniedMcp = await deniedPlatformClient("mcp-upstream", "Web");
    assert.ok(deniedNativeWeb.clientSecret && !deniedNativeCli.clientSecret && deniedMcp.clientSecret);
    await prisma.mcpOAuthUpstreamClient.create({
      data: { tenantId: tenantA.id, clientId: deniedMcp.clientId },
    });
    // The live target's signing key is returned by ZITADEL at creation.
    // Use exactly that key for the production validator, not a fixture secret.
    let currentSigningKey = "";
    const actionConfig = { get: (key: string) => ({
      RP_APP_CONSUMER_ACTIONS_V2_ENABLED: "true",
      RP_APP_CONSUMER_ACTIONS_V2_CERTIFIED: "true",
      RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY: currentSigningKey,
      OIDC_ISSUER_URL: issuer,
      OIDC_CLIENT_ID: deniedNativeWeb.clientId,
      OIDC_CLI_CLIENT_ID: deniedNativeCli.clientId,
      RP_MCP_RESOURCE_OAUTH_ENABLED: "true",
      OIDC_INVITATION_CLIENT_ID: inviteClient.clientId!,
      RP_INVITATION_ONBOARDING_ENABLED: "true",
    } as Record<string, string>)[key] } as unknown as ConfigService;
    // Existing integration exercises tenant application grants, not ChatGPT
    // DCR. Keep an explicit fail-closed verifier for the newer constructor.
    const realAuthorization = new AppConsumerActionService(
      actionConfig, consumerService,
      { isTrustedChatGptClient: () => Promise.resolve(false) } as never,
    );
    const consumerGate = await startActionProof({
      api, issuer, testUserId: userAId, testProjectId: projectA,
      targetName: "rp-398-real-prisma-client-grants-" + suffix,
      https: true,
      async authorize(raw, signature, signingKey) {
        currentSigningKey = signingKey;
        try {
          await realAuthorization.authorize(raw, signature);
        } catch (error) {
          // Diagnostics are intentionally restricted to this disposable CI
          // issuer and a fixed whitelist of server-authored messages; never
          // print webhook bodies, signing keys, client IDs or user identities.
          const payload = JSON.parse(raw.toString("utf8")) as {
            function?: string;
            user?: { id?: string };
            application?: { client_id?: string };
          };
          const reason = error instanceof Error && [
            "App Consumer authorization target disabled",
            "App Consumer target signing key unavailable",
            "Invalid ZITADEL Action signature",
            "Invalid Action payload",
            "Unsupported Action function",
            "ZITADEL Action user or client identity missing",
            "Issuer not configured",
            "OIDC client access denied",
            "RP native login denied",
          ].includes(error.message) ? error.message : "unclassified-denial";
          const knownAllowed =
            (payload.user?.id === userAId && payload.application?.client_id === web.clientId) ||
            (payload.user?.id === userBId && payload.application?.client_id === foreignWeb.clientId);
          if (knownAllowed && payload.user?.id && payload.application?.client_id) {
            const grant = await consumerService.mayIssueClientToken(
              issuer, payload.user.id, payload.application.client_id,
            ).catch(() => null);
            console.error("Isolated App Consumer expected-allow rejected:",
              { reason, expectedFunction: payload.function === "function/preaccesstoken",
                currentGrant: grant });
          }
          throw error;
        }
      },
    });
    const refreshClient = async (clientId: string, clientSecret: string, refreshToken: string) =>
      fetch(discovery.token_endpoint!, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
        signal: AbortSignal.timeout(20_000),
      });
    let suspendedB = false;
    try {
      // #537: browser registration through real RP invitation start/complete,
      // real verified ZITADEL mail, real membership and exact-client grant.
      // Keep auto activation controlled by the test so readiness can be
      // observed before calling the real reconciliation/activation path.
      const invitationData = syntheticInvitation();
      const p = prisma as unknown as PrismaService;
      // P2 regression: deterministic latency above Prisma's default 5s
      // transaction budget, while preserving the actual HTTPS ownership
      // read and real PostgreSQL transaction. Delay only the positive
      // invitation's next check, never the foreign-owner negative case.
      let delayInvitationOwnership = false;
      let slowOwnershipVerified = false;
      class InvitationLatencyProjects extends ZitadelTenantProjectService {
        override async verifyMemberOrganization(userId: string): Promise<void> {
          const delayed = delayInvitationOwnership;
          if (delayed) {
            delayInvitationOwnership = false;
            await new Promise<void>(resolve => setTimeout(resolve, 6_000));
          }
          await super.verifyMemberOrganization(userId);
          if (delayed) slowOwnershipVerified = true;
        }
      }
      const invitationOidc = new TenantOidcService(p, new InvitationLatencyProjects(config), config);
      const invitationTenants = new TenantsService(p, {
        sendTenantInvitation: () => Promise.resolve({ attempted: false, sent: false }),
      } as never, invitationOidc);
      const oidcAuth = new OidcAuthService(config, p);
      const onboarding = new TenantInvitationOnboardingService(p, oidcAuth, invitationTenants, config);
      process.env.AUTH_COOKIE_SECURE = "true";
      const sessions = new AuthSessionService(config, p, oidcAuth, new EncryptionService(config));
      Object.assign(process.env, {
        RP_APP_CONSUMER_ACTIONS_V2_ENABLED: "true",
        RP_APP_CONSUMER_ACTIONS_V2_CERTIFIED: "true",
        RP_APP_CONSUMER_ACTIONS_V2_TARGET_ID: consumerGate.targetId,
        RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL: consumerGate.endpoint,
        RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY: consumerGate.signingKey,
      });
      // SEC-02: the same shared acceptance boundary is used by the
      // authenticated /invitations/accept route. A real foreign-owner human
      // must not consume an invite even with an active RP identity.
      const foreignFixture = syntheticInvitation();
      const foreignResponse = await fetch(issuer + "/management/v1/users/human/_import", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { authorization: "Bearer " + token, "content-type": "application/json",
          "x-zitadel-orgid": defaultOrg.org.id },
        body: JSON.stringify({
          userName: foreignFixture.email, profile: { firstName: "Foreign", lastName: "Fixture" },
          email: { email: foreignFixture.email, isEmailVerified: true },
          password: foreignFixture.password, passwordChangeRequired: false,
        }),
      });
      assert.ok(foreignResponse.ok, "Could not create disposable foreign-organization fixture");
      const foreign = await foreignResponse.json() as { userId?: string };
      assert.ok(foreign.userId, "Foreign fixture missing immutable subject");
      const foreignReadback = await fetch(issuer + "/management/v1/users/" + encodeURIComponent(foreign.userId), {
        redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { authorization: "Bearer " + token, "x-zitadel-orgid": defaultOrg.org.id },
      });
      assert.ok(foreignReadback.ok, "Could not verify foreign test user ownership");
      const foreignUserProof = await foreignReadback.json() as { user?: { id?: string; details?: { resourceOwner?: string } } };
      assert.equal(foreignUserProof.user?.id, foreign.userId);
      assert.equal(foreignUserProof.user?.details?.resourceOwner, defaultOrg.org.id);
      const foreignActor = await prisma.user.create({ data: {
        email: foreignFixture.email, displayName: "Foreign fixture", status: UserStatus.Active,
        identities: { create: { providerType: "zitadel", issuer, externalSubject: foreign.userId } },
      } });
      const foreignInvite = await invitationTenants.createInvitation(tenantA.id, {
        email: foreignFixture.email, roleIds: ["sso-login"], oauthApplicationIds: [apps[0].id],
        nativeApplicationKeys: ["web"],
      }, { id: userA.id, email: userA.email, displayName: userA.displayName, status: UserStatus.Active });
      const providerBeforeForeign = await prisma.tenantOidcProvider.findUniqueOrThrow({ where: { tenantId: tenantA.id } });
      await assert.rejects(invitationTenants.acceptInvitation({ token: foreignInvite.token }, foreignActor),
        /ZITADEL member organization or active identity is not verified|ZITADEL tenant project operation failed \(HTTP (403|404)\)/);
      assert.equal(await prisma.tenantMembership.count({ where: { tenantId: tenantA.id, userId: foreignActor.id } }), 0);
      assert.ok(await prisma.tenantInvitation.findUnique({ where: { id: foreignInvite.id } }));
      assert.deepEqual(await prisma.tenantOidcProvider.findUniqueOrThrow({ where: { tenantId: tenantA.id } }),
        providerBeforeForeign, "Foreign invitation mutated provider readiness");
      await prisma.tenantInvitation.delete({ where: { id: foreignInvite.id } });
      await prisma.user.delete({ where: { id: foreignActor.id } });
      console.log("PASS: SEC-02 real foreign-owner identity rejected by shared acceptance before membership or provider change");
      const invite = await invitationTenants.createInvitation(tenantA.id, {
        email: invitationData.email, roleIds: ["sso-login"],
        oauthApplicationIds: [apps[0].id], nativeApplicationKeys: [],
      }, { id: userA.id, email: userA.email, displayName: userA.displayName, status: UserStatus.Active });
      delayInvitationOwnership = true;
      await registerInvitedHuman({
        onboarding, tenants: invitationTenants, sessions, readiness: tenants,
        token: invite.token, ...invitationData,
      });
      assert.ok(slowOwnershipVerified, "Delayed real native ownership verification was not exercised");
      console.log("PASS: P2 real PostgreSQL invitation commits after 6s injected ownership latency and actual HTTPS verification");
      const userC = await prisma.user.findUniqueOrThrow({
        where: { email: invitationData.email }, include: { identities: true },
      });
      assert.equal(userC.identities.length, 1);
      const userCId = userC.identities[0].externalSubject;
      await projects.verifyMemberOrganization(userCId);
      assert.ok(consumerGate.events().some(event => event.userId === userCId &&
        event.clientId === inviteClient.clientId && event.decision === "allow"),
      "Actual signed invitation Action allow not observed");
      console.log("PASS: SEC-03 invitation-only JWT client exercised the real signed Action");
      // Acceptance atomically disables the provider until upstream reconciliation.
      // Even the explicitly invited client must fail closed while pending.
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, web.clientId), false);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, secondWeb.clientId), false);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, foreignWeb.clientId), false);
      assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userCId, "web"), false);
      assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userCId, "cli"), false);
      assert.equal(await consumerService.mayIssueMcpDcrToken(issuer, userCId), false);
      assert.deepEqual(await tenants.memberReadiness(tenantA.id, userC.id),
        { status: "pending", reason: "UPSTREAM_GRANT_PENDING" });
      const denyInvitedClient = async (
        client: { clientId: string; clientSecret?: string | null },
        targetProject: string,
        requireSignedAction: boolean,
        scenario: "pending" | "foreign" | "native-web" | "native-cli" | "mcp",
      ) => {
        const before = consumerGate.events().length;
        let denied = false;
        let failure = "unexpected";
        const expected = requireSignedAction ? /^ZITADEL OIDC_TOKEN_EXCHANGE_DENIED HTTP 4[0-9][0-9]$/ :
          /^(OIDC_PROJECT_GRANT_DENIED|OIDC_AUTHORIZATION_DENIED|ZITADEL OIDC_TOKEN_EXCHANGE_DENIED HTTP 4[0-9][0-9])$/;
        try {
          await runOidcAuthorizationE2E({
            issuer, projectId: targetProject, foreignProjectId: targetProject === projectA ? projectB : projectA,
            clientId: client.clientId, clientSecret: client.clientSecret ?? "",
            userId: userCId, userName: invitationData.email, password: invitationData.password,
            expectDenied: true,
          });
        } catch (error) {
          denied = error instanceof Error && expected.test(error.message);
          if (error instanceof Error) {
            if (/^OIDC_DENIAL_UNPROVEN (password|loginname|issuer|other) name=(true|false) password=(true|false)$/.test(error.message)) {
              failure = error.message;
            } else if (error.message === "SECURITY: forbidden client received a real token response") {
              failure = "unexpected-token-response";
            } else if (/^ZITADEL OIDC_(TOKEN_EXCHANGE_DENIED|AUTH_REQUEST_NOT_FOUND) HTTP [1-5][0-9][0-9]$/.test(error.message)) {
              failure = error.message;
            }
          }
        }
        // Do not surface arbitrary browser error text, authorization URLs or
        // raw issuer responses as failed assertion diagnostics.
        assert.ok(denied, "Expected explicit OAuth policy denial was not proven: " + scenario + " (" + failure + ")");
        const events = consumerGate.events().slice(before).filter(e =>
          e.userId === userCId && e.clientId === client.clientId);
        assert.ok(!events.some(e => e.decision === "allow"), "Forbidden client Action allowed issuance");
        if (requireSignedAction) assert.ok(events.some(e => e.decision === "deny"),
          "Expected explicit signed Action denial was not observed");
      };
      // Real browser/code exchange denial before upstream grant exists.
      assert.equal(await projects.findExistingMemberGrant(userCId, projectA), null,
        "Pending user already has an upstream grant");
      await denyInvitedClient(web, projectA, false, "pending");
      console.log("PASS: SEC-03 real pending invitation tenant client denied");
      await tenants.activate(tenantA.id, true);
      const grantC = await prisma.tenantOidcGrant.findFirstOrThrow({
        where: { tenantId: tenantA.id, userId: userC.id },
      });
      assert.ok(grantC.zitadelGrantId);
      const remoteGrantC = grantC.zitadelGrantId;
      await tenants.activate(tenantA.id, true);
      assert.equal((await prisma.tenantOidcGrant.findFirstOrThrow({
        where: { tenantId: tenantA.id, userId: userC.id },
      })).zitadelGrantId, remoteGrantC, "Repeated reconciliation changed the grant");
      const memberC = await prisma.tenantMembership.findUniqueOrThrow({
        where: { userId_tenantId: { userId: userC.id, tenantId: tenantA.id } },
      });
      const onlyA = await prisma.tenantAppClientGrant.findFirstOrThrow({
        where: { tenantId: tenantA.id, membershipId: memberC.id, oauthApplicationId: apps[0].id },
      });
      assert.deepEqual(await tenants.memberReadiness(tenantA.id, userC.id), { status: "ready" });
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, web.clientId), true);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, secondWeb.clientId), false);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, foreignWeb.clientId), false);
      assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userCId, "web"), false);
      assert.equal(await consumerService.mayIssueNativeRpToken(issuer, userCId, "cli"), false);
      assert.equal(await consumerService.mayIssueMcpDcrToken(issuer, userCId), false);
      assert.equal(await projects.findExistingMemberGrant(userCId, projectB), null,
        "Invited user unexpectedly has a foreign project grant");
      await denyInvitedClient(foreignWeb, projectB, false, "foreign");
      await denyInvitedClient(deniedNativeWeb, bootstrapProject, true, "native-web");
      await denyInvitedClient(deniedNativeCli, bootstrapProject, true, "native-cli");
      assert.equal(await consumerService.mayIssueMcpUpstreamToken(issuer, userCId, deniedMcp.clientId), false);
      await denyInvitedClient(deniedMcp, bootstrapProject, true, "mcp");
      console.log("PASS: SEC-03 real foreign project, native Web/CLI and tenant-bound MCP upstream token denial for invited user");
      const issuedC = await runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: web.clientId, clientSecret: web.clientSecret,
        userId: userCId, userName: invitationData.email,
        password: invitationData.password, skipLogout: true,
      });
      await assert.rejects(runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: secondWeb.clientId, clientSecret: secondWeb.clientSecret,
        userId: userCId, userName: invitationData.email, password: invitationData.password,
      }), /OIDC_TOKEN_EXCHANGE_DENIED/);
      assert.ok(consumerGate.events().some(e => e.userId === userCId &&
        e.clientId === secondWeb.clientId && e.decision === "deny"));
      const renewedC = await refreshClient(web.clientId, web.clientSecret, issuedC.refreshToken);
      assert.equal(renewedC.status, 200, "Newly provisioned user C could not refresh allowed client A");
      const tokenC = await renewedC.json() as { refresh_token?: string };
      assert.ok(tokenC.refresh_token);
      assert.ok(consumerGate.events().some(e => e.userId === userCId &&
        e.clientId === web.clientId && e.decision === "allow"));
      // A and B share tenant project, but only A is entitled for C.
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, secondWeb.clientId), false);
      await prisma.tenantAppClientGrant.update({
        where: { id: onlyA.id }, data: { enabled: false, updatedBy: userA.id },
      });
      const cRevoked = await refreshClient(web.clientId, web.clientSecret, tokenC.refresh_token);
      assert.ok(!cRevoked.ok, "SECURITY: newly onboarded SSO-only client access survived revocation");
      assert.ok(consumerGate.events().some(e => e.userId === userCId &&
        e.clientId === web.clientId && e.decision === "deny"));
      // Removing the real remote grant must withdraw readiness even while
      // RP still has a locally Active grant row.
      await projects.revokeMember(userCId, remoteGrantC);
      assert.deepEqual(await tenants.memberReadiness(tenantA.id, userC.id),
        { status: "pending", reason: "UPSTREAM_GRANT_UNVERIFIED" });
      // Recovery must work with the stale local ID intact (SEC-01).
      await tenants.activate(tenantA.id, true);
      const recoveredC = await prisma.tenantOidcGrant.findUniqueOrThrow({ where: { id: grantC.id } });
      assert.ok(recoveredC.zitadelGrantId && recoveredC.zitadelGrantId !== remoteGrantC);
      await projects.verifyMemberGrant(userCId, recoveredC.zitadelGrantId, projectA);
      assert.deepEqual(await tenants.memberReadiness(tenantA.id, userC.id), { status: "ready" });
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, web.clientId), false);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, secondWeb.clientId), false);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, foreignWeb.clientId), false);
      await tenants.activate(tenantA.id, true);
      assert.equal((await prisma.tenantOidcGrant.findUniqueOrThrow({ where: { id: grantC.id } })).zitadelGrantId,
        recoveredC.zitadelGrantId, "Recovery must be idempotent");
      // Also adopt an externally replaced direct grant, without creating
      // a duplicate or replacing the durable tracking row.
      await projects.revokeMember(userCId, recoveredC.zitadelGrantId);
      const replacementC = await projects.assignMember(userCId, projectA);
      await tenants.activate(tenantA.id, true);
      assert.equal((await prisma.tenantOidcGrant.findUniqueOrThrow({ where: { id: grantC.id } })).zitadelGrantId,
        replacementC, "A unique verified replacement was not recovered");
      await projects.verifyMemberGrant(userCId, replacementC, projectA);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, web.clientId), false);
      // Codex P2: fail the actual PostgreSQL transaction after the real
      // upstream replacement was assigned and local Active was staged.
      await projects.revokeMember(userCId, replacementC);
      const rollbackPrisma = {
        tenant: prisma.tenant,
        tenantOidcProvider: prisma.tenantOidcProvider,
        tenantOidcGrant: prisma.tenantOidcGrant,
        $transaction: (callback: (tx: Prisma.TransactionClient) => Promise<unknown>,
          options: { maxWait: number; timeout: number }) =>
          prisma.$transaction(async tx => {
            await callback(tx);
            throw new Error("isolated replacement commit failure");
          }, options),
      } as unknown as PrismaService;
      const rollbackService = new TenantOidcService(rollbackPrisma, projects, config);
      await assert.rejects(rollbackService.reconcileGrants(tenantA.id), /isolated replacement commit failure/);
      const durableIntent = await prisma.tenantOidcGrant.findUniqueOrThrow({ where: { id: grantC.id } });
      assert.equal(durableIntent.zitadelGrantId, null, "Rolled-back replacement restored stale ID");
      assert.equal(durableIntent.status, "Pending");
      const orphan = await projects.findExistingMemberGrant(userCId, projectA);
      assert.ok(orphan && orphan !== replacementC, "Real upstream replacement missing after rollback");
      await prisma.$transaction(async tx => {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantA.id}::uuid FOR UPDATE`);
        await tenants.revokeGrantBeforeMembershipRemoval(tenantA.id, userC.id, tx);
      });
      assert.equal(await projects.findExistingMemberGrant(userCId, projectA), null,
        "Upstream replacement survived revocation of durable pending intent");
      assert.equal(await prisma.tenantOidcGrant.findUnique({ where: { id: grantC.id } }), null);
      await tenants.activate(tenantA.id, true);
      // Also cover a pre-fix stale tracked row with a different real grant.
      const legacyTracking = await prisma.tenantOidcGrant.findUniqueOrThrow({
        where: { tenantId_userId: { tenantId: tenantA.id, userId: userC.id } },
      });
      assert.ok(legacyTracking.zitadelGrantId);
      await projects.revokeMember(userCId, legacyTracking.zitadelGrantId);
      const legacyReplacement = await projects.assignMember(userCId, projectA);
      await projects.verifyMemberGrant(userCId, legacyReplacement, projectA);
      await prisma.$transaction(async tx => {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantA.id}::uuid FOR UPDATE`);
        await tenants.revokeGrantBeforeMembershipRemoval(tenantA.id, userC.id, tx);
      });
      assert.equal(await projects.findExistingMemberGrant(userCId, projectA), null,
        "Replacement survived stale tracked-ID revocation");
      assert.equal(await prisma.tenantOidcGrant.findUnique({ where: { id: legacyTracking.id } }), null);
      await tenants.activate(tenantA.id, true);
      assert.equal(await consumerService.mayIssueClientToken(issuer, userCId, web.clientId), false);
      console.log("PASS: Codex P2 real PostgreSQL rollback preserves intent; real replacement and legacy stale ID revoked");
      console.log("PASS: SEC-01 real stale grant recovery without local DB deletion");
      console.log("PASS: #537/#463 real browser invitation and SSO-only member: pending before grant, " +
        "native verified ready, client A token, B denied, revocation and remote-loss pending");

      // Real signed approval for both isolated tenants.
      const allowA = await runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: web.clientId, clientSecret: web.clientSecret,
        userId: userAId, userName: "oidc-live-" + suffix + "-a",
        password: "E2e!Test-" + suffix + "-a", skipLogout: true,
      });
      const allowB = await runOidcAuthorizationE2E({
        issuer, projectId: projectB, foreignProjectId: projectA,
        clientId: foreignWeb.clientId, clientSecret: foreignWeb.clientSecret,
        userId: userBId, userName: "oidc-live-" + suffix + "-b",
        password: "E2e!Test-" + suffix + "-b", skipLogout: true,
      });
      const allowARefresh = await refreshClient(web.clientId, web.clientSecret, allowA.refreshToken);
      assert.equal(allowARefresh.status, 200, "Authorized tenant A client refresh failed");
      const rotatedA = await allowARefresh.json() as { refresh_token?: string };
      assert.ok(rotatedA.refresh_token, "ZITADEL did not issue a rotated allowed-A refresh token");
      const allowBRefresh = await refreshClient(foreignWeb.clientId, foreignWeb.clientSecret, allowB.refreshToken);
      assert.equal(allowBRefresh.status, 200, "Authorized tenant B client refresh failed");
      const rotatedB = await allowBRefresh.json() as { refresh_token?: string };
      assert.ok(rotatedB.refresh_token, "ZITADEL did not issue a rotated allowed-B refresh token");

      // A GLOBAL interrupting target that stops answering must block even
      // an otherwise entitled client, rather than silently issuing a refresh
      // token without RP authorization. This is why staging/rollback of the
      // target cannot be an unconditional installer upgrade step.
      let safelyRotatedA = rotatedA.refresh_token;
      consumerGate.simulateOutage(true);
      try {
        const eventOffset = consumerGate.events().length;
        const outage = await refreshClient(web.clientId, web.clientSecret, safelyRotatedA);
        assert.ok(!outage.ok,
          "SECURITY: ZITADEL minted a token while the global Actions V2 webhook failed");
        assert.ok(consumerGate.events().slice(eventOffset).some(event =>
          event.userId === userAId && event.clientId === web.clientId &&
          event.decision === "deny"),
        "SECURITY: outage did not reach the signed blocking Action target");
      } finally {
        consumerGate.simulateOutage(false);
      }
      // Recover using a fresh Authorization Code+PKCE flow: a failed refresh
      // may already have been consumed or rotated by the issuer.
      const recoveredA = await runOidcAuthorizationE2E({
        issuer, projectId: projectA, foreignProjectId: projectB,
        clientId: web.clientId, clientSecret: web.clientSecret,
        userId: userAId, userName: "oidc-live-" + suffix + "-a",
        password: "E2e!Test-" + suffix + "-a", skipLogout: true,
      });
      const afterRecovery = await refreshClient(
        web.clientId, web.clientSecret, recoveredA.refreshToken);
      assert.equal(afterRecovery.status, 200,
        "Authorized refresh remained unavailable after the global webhook recovered");
      const recoveredATokens = await afterRecovery.json() as { refresh_token?: string };
      assert.ok(recoveredATokens.refresh_token,
        "ZITADEL did not issue a rotated refresh after restoring the global callback");
      safelyRotatedA = recoveredATokens.refresh_token;
      console.log("PASS: signed global preaccesstoken target outage denies valid refresh, recovery restores authorization");

      for (const [remote, tokenResult] of [
        [secondWeb, denyAToken], [foreignDeniedWeb, denyBToken],
      ] as const) {
        assert.ok(remote.clientSecret, "Live Web OAuth client must have a secret");
        const response = await refreshClient(
          remote.clientId, remote.clientSecret, tokenResult.refreshToken,
        );
        assert.ok(!response.ok, "SECURITY: ungranted App Consumer client refreshed successfully");
        assert.ok(consumerGate.events().some(event =>
          event.clientId === remote.clientId && event.decision === "deny"),
        "SECURITY: ungranted client refresh bypassed the signed Actions V2 policy");
      }
      for (const clientId of [web.clientId, foreignWeb.clientId]) {
        assert.ok(consumerGate.events().some(event =>
          event.clientId === clientId && event.decision === "allow"),
        "SECURITY: valid App Consumer client did not traverse signed Actions V2");
      }

      // Revocation must stop fresh tokens, not only hide a UI grant.
      await prisma.tenantAppClientGrant.update({
        where: { id: grantedA.id }, data: { enabled: false, updatedBy: userA.id },
      });
      assert.equal(await consumerService.mayIssueClientToken(issuer, userAId, web.clientId), false);
      const beforeRevoked = consumerGate.events().length;
      const revoked = await refreshClient(web.clientId, web.clientSecret, safelyRotatedA);
      assert.ok(!revoked.ok, "SECURITY: RP grant revocation allowed token refresh");
      assert.ok(consumerGate.events().slice(beforeRevoked).some(event =>
        event.clientId === web.clientId && event.userId === userAId && event.decision === "deny"),
      "SECURITY: revoked grant did not deny its freshly rotated refresh in signed Actions V2");

      await prisma.tenantMembership.update({
        where: { id: members[1].id }, data: { status: MembershipStatus.Suspended },
      });
      suspendedB = true;
      assert.equal(await consumerService.mayIssueClientToken(issuer, userBId, foreignWeb.clientId), false);
      const beforeSuspended = consumerGate.events().length;
      const suspended = await refreshClient(foreignWeb.clientId, foreignWeb.clientSecret, rotatedB.refresh_token);
      assert.ok(!suspended.ok, "SECURITY: suspended consumer refreshed OAuth token");
      assert.ok(consumerGate.events().slice(beforeSuspended).some(event =>
        event.clientId === foreignWeb.clientId && event.userId === userBId && event.decision === "deny"),
      "SECURITY: suspended consumer did not deny its rotated refresh in signed Actions V2");

      console.log("PASS: real signed production App Consumer authorization, 2 users x 2 client IDs per tenant x 2 tenants; revoke and suspended refresh denied.");
    } finally {
      if (suspendedB) {
        await prisma.tenantMembership.update({
          where: { id: members[1].id }, data: { status: MembershipStatus.Active },
        });
      }
      await prisma.mcpOAuthUpstreamClient.deleteMany({ where: { tenantId: tenantA.id, clientId: deniedMcp.clientId } });
      delete process.env.RP_APP_CONSUMER_ACTIONS_V2_ENABLED;
      delete process.env.RP_APP_CONSUMER_ACTIONS_V2_CERTIFIED;
      delete process.env.RP_APP_CONSUMER_ACTIONS_V2_TARGET_ID;
      delete process.env.RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL;
      delete process.env.RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY;
      await consumerGate.close();
    }

    await tenants.revokeGrantBeforeMembershipRemoval(tenantA.id, userA.id);
    await prisma.tenantMembership.update({
      where: { userId_tenantId: { userId: userA.id, tenantId: tenantA.id } },
      data: { status: MembershipStatus.Suspended },
    });
    await assertRevokedRefreshCannotAuthorizeTenant(liveLogin);
    assert.equal((await tenants.get(tenantA.id)).enabled, false,
      "Tenant IdP must fail closed after revocation");
    const revoked = await fetch(issuer + "/management/v1/users/" + userAId +
      "/grants/" + rowA.zitadelGrantId, { headers: {
      authorization: "Bearer " + token, "x-zitadel-orgid": orgId,
    } });
    assert.equal(revoked.status, 404, "Revoked ZITADEL grant remains usable");
    const stillB = await api<{ userGrant: { projectId: string } }>(
      "GET", "/management/v1/users/" + userBId + "/grants/" + rowB.zitadelGrantId,
    );
    assert.equal(stillB.userGrant.projectId, projectB, "Tenant A revocation harmed Tenant B");
    // New evidence on the synthetic isolated ZITADEL user: verify that a
    // password-checked session cannot claim MFA until real TOTP validation.
    // Run AFTER browser/OIDC token paths so enrollment does not change those
    // flows or silently alter other identity-provider policy.
    await proveIsolatedTotpMfa({
      api, userId: userAId,
      loginName: "oidc-live-" + suffix + "-a",
      password: "E2e!Test-" + suffix + "-a",
    });
    await proveDroppedDcrRegistrationResponse();
    console.log("PASS: real HTTPS issuer/discovery/JWKS, two independent projects and client types,");
    console.log("  membership-backed grants, cross-tenant denial and live grant revocation.");
    console.log("PENDING: production migration certification, RP Web/CLI live refresh and MFA/recovery,");
    console.log("  formal consent coverage and already-issued token expiry are not certified by this suite.");
  } finally {
    for (const app of ownedApps.reverse()) {
      await clients.delete(app.id, app.projectId).catch(() => undefined);
    }
    for (const tenantId of createdTenants) {
      await tenants.delete(tenantId).catch(() => undefined);
    }
    await prisma.$disconnect();
  }
}
async function mainLoginV2Invitation() {
  assert.equal(process.env.RP_LOGIN_V2_E2E_ISOLATED, "true");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(process.env.ZITADEL_VERSION, "v4.19.5");
  const database = new URL(required("DATABASE_URL"));
  assert.equal(database.hostname, "localhost");
  assert.equal(database.port, "55432");
  assert.equal(database.pathname, "/resource_portal");
  let gate: Awaited<ReturnType<typeof startActionProof>> | undefined;
  let stage = "setup";
  try {
    const defaultOrg = await api<{ org?: { id?: string } }>("GET", "/admin/v1/orgs/default");
    assert.ok(defaultOrg.org?.id && defaultOrg.org.id !== orgId, "Distinct organization fixture required");
    const suffix = randomUUID().slice(0, 12);
    const actorSubject = await createZitadelHuman(suffix + "-v2-owner");
    const actor = await prisma.user.create({ data: {
      email: "v2-owner-" + suffix + "@example.test", displayName: "V2 fixture owner",
      status: UserStatus.Active,
      identities: { create: { providerType: "zitadel", issuer, externalSubject: actorSubject } },
    } });
    await prisma.role.upsert({ where: { id: "sso-login" },
      create: { id: "sso-login", name: "SSO Login", permissions: [] }, update: {} });
    await prisma.role.upsert({ where: { id: "tenant-owner" },
      create: { id: "tenant-owner", name: "Tenant Owner", permissions: [] }, update: {} });
    const tenant = await prisma.tenant.create({ data: {
      name: "rp537-v2-" + suffix, displayName: "V2 invitation fixture", contactEmail: actor.email,
      memberships: { create: { userId: actor.id, createdBy: actor.id, status: MembershipStatus.Active,
        roles: { create: [{ roleId: "tenant-owner" }] } } },
    } });
    const provider = await tenants.provision(tenant.id);
    assert.ok(provider.projectId);
    const project = await projects.readProject(provider.projectId);
    assert.equal(project.hasProjectCheck, true);
    assert.equal(project.projectRoleCheck, true);
    const web = await clients.provision({ name: "rp537-v2-tenant-app-" + suffix, type: "Web",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"], postLogoutRedirectUris: [] }, provider.projectId);
    assert.ok(web.clientId);
    const application = await prisma.oAuthApplication.create({ data: {
      tenantId: tenant.id, name: "V2 tenant application", type: "Web",
      redirectUris: ["http://127.0.0.1:8765/oidc/callback"], postLogoutRedirectUris: [],
      zitadelApplicationId: web.applicationId, zitadelProjectId: provider.projectId, clientId: web.clientId,
      createdBy: actor.id, updatedBy: actor.id,
    } });
    const bootstrap = await api<{ id?: string }>("POST", "/management/v1/projects", {
      name: "rp537-v2-invitation-identity-" + suffix,
      projectRoleCheck: false, hasProjectCheck: false, projectRoleAssertion: false,
    });
    assert.ok(bootstrap.id);
    const inviteClient = await api<{ appId?: string; clientId?: string; clientSecret?: string }>(
      "POST", "/management/v1/projects/" + encodeURIComponent(bootstrap.id) + "/apps/oidc", {
        name: "rp537-v2-identity-only-" + suffix,
        redirectUris: [invitationCallback],
        responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
        grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
        appType: "OIDC_APP_TYPE_WEB", authMethodType: "OIDC_AUTH_METHOD_TYPE_BASIC",
        // Match the installer invitation client. ZITADEL v4.19.5 invokes
        // PreAccessTokenCreation from createJWT, not opaque bearer issuance.
        version: "OIDC_VERSION_1_0", devMode: false,
        accessTokenType: "OIDC_TOKEN_TYPE_JWT", idTokenUserinfoAssertion: true,
      });
    assert.ok(inviteClient.appId && inviteClient.clientId && inviteClient.clientSecret,
      "Isolated invitation client was not provisioned");
    stage = "v2-invitation-client-readback";
    const inviteReadback = await api<{ app?: { id?: string; oidcConfig?: {
      clientId?: string; accessTokenType?: string;
    } } }>("GET", "/management/v1/projects/" + encodeURIComponent(bootstrap.id) +
      "/apps/" + encodeURIComponent(inviteClient.appId));
    assert.equal(inviteReadback.app?.id, inviteClient.appId, "Invitation app readback ID mismatch");
    assert.equal(inviteReadback.app?.oidcConfig?.clientId, inviteClient.clientId, "Invitation client readback mismatch");
    assert.equal(inviteReadback.app?.oidcConfig?.accessTokenType, "OIDC_TOKEN_TYPE_JWT",
      "Invitation fixture must exercise the signed preaccesstoken hook");
    stage = "v2-smtp-setup";
    const smtp = await api<{ id?: string }>("POST", "/admin/v1/email/smtp", {
      senderAddress: "no-reply@example.test", senderName: "RP isolated invitation",
      host: "127.0.0.1:1025", tls: false, none: {},
    });
    assert.ok(smtp.id, "Isolated SMTP provider was not created");
    await api("POST", "/admin/v1/email/" + encodeURIComponent(smtp.id) + "/_activate", {});
    Object.assign(process.env, {
      RP_INVITATION_ONBOARDING_ENABLED: "true",
      AUTH_COOKIE_SECURE: "true",
      TENANT_OIDC_ACTIVATION_ALLOWED: "auto",
      TENANT_OIDC_AUTO_ROLLOUT: "true",
      RP_APP_CONSUMER_ACTIONS_V2_ENABLED: "true",
      RP_APP_CONSUMER_ACTIONS_V2_CERTIFIED: "true",
      OIDC_INVITATION_CLIENT_ID: inviteClient.clientId,
      OIDC_INVITATION_CLIENT_SECRET: inviteClient.clientSecret,
      OIDC_INVITATION_REDIRECT_URI: invitationCallback,
    });
    const p = prisma as unknown as PrismaService;
    const consumers = new AppConsumersService(p);
    const authorization = new AppConsumerActionService(config, consumers, new McpDcrClientVerifierService(config));
    gate = await startActionProof({ api, issuer, testUserId: actorSubject, testProjectId: provider.projectId,
      targetName: "rp537-v2-invitation-action-" + suffix, https: true,
      async authorize(raw, signature, signingKey) {
        process.env.RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY = signingKey;
        await authorization.authorize(raw, signature);
      },
    });
    Object.assign(process.env, {
      RP_APP_CONSUMER_ACTIONS_V2_TARGET_ID: gate.targetId,
      RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL: gate.endpoint,
      RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY: gate.signingKey,
    });
    const invitationTenants = new TenantsService(p, {
      sendTenantInvitation: () => Promise.resolve({ attempted: false, sent: false }),
    } as never, tenants);
    const oidcAuth = new OidcAuthService(config, p);
    const onboarding = new TenantInvitationOnboardingService(p, oidcAuth, invitationTenants, config);
    const sessions = new AuthSessionService(config, p, oidcAuth, new EncryptionService(config));
    assert.equal(onboarding.isOnboardingAvailable(), true);
    const fixture = syntheticInvitation();
    assert.equal(await prisma.user.count({ where: { email: fixture.email } }), 0);
    const invite = await invitationTenants.createInvitation(tenant.id, {
      email: fixture.email, roleIds: ["sso-login"], oauthApplicationIds: [application.id], nativeApplicationKeys: [],
    }, actor);
    stage = "v2-browser-registration";
    await registerInvitedHuman({ onboarding, tenants: invitationTenants, sessions, readiness: tenants,
      token: invite.token, ...fixture, loginVersion: "v2" });
    // Every stage is a fixed non-sensitive label, never dump Prisma records,
    // upstream JSON, emails, IDs, secrets, or AssertionError actual/expected.
    stage = "v2-persisted-user";
    const member = await prisma.user.findUniqueOrThrow({ where: { email: fixture.email }, include: { identities: true } });
    assert.equal(member.status, UserStatus.Active);
    stage = "v2-identity-count";
    assert.equal(member.identities.length, 1);
    const identity = member.identities[0];
    stage = "v2-identity-issuer";
    assert.equal(identity.issuer, issuer);
    stage = "v2-identity-native";
    assert.equal(identity.providerType, "zitadel");
    assert.equal(identity.identityProviderId, null);
    stage = "v2-upstream-owner";
    await projects.verifyMemberOrganization(identity.externalSubject);
    stage = "v2-upstream-email-readback";
    const upstream = await api<{ user?: { human?: { email?: { email?: string; isEmailVerified?: boolean } } } }>(
      "GET", "/management/v1/users/" + encodeURIComponent(identity.externalSubject));
    assert.equal(upstream.user?.human?.email?.email, fixture.email);
    stage = "v2-upstream-email-verified";
    assert.equal(upstream.user?.human?.email?.isEmailVerified, true);
    stage = "v2-invitation-consumed";
    assert.equal(await prisma.tenantInvitation.count({ where: { id: invite.id } }), 0);
    stage = "v2-no-rp-session";
    assert.equal(await prisma.portalSession.count({ where: { userId: member.id } }), 0);
    stage = "v2-signed-invitation-action";
    assert.ok(gate.events().some(event => event.userId === identity.externalSubject &&
      event.clientId === inviteClient.clientId && event.decision === "allow"), "Actual signed invitation Action allow not observed");
    console.log("PASS: SEC-03 Login V2 persisted native identity, verified email and real signed invitation Action");
    stage = "v2-pending-readiness";
    assert.deepEqual(await tenants.memberReadiness(tenant.id, member.id),
      { status: "pending", reason: "UPSTREAM_GRANT_PENDING" });
    stage = "v2-pending-no-grant";
    assert.equal(await projects.findExistingMemberGrant(identity.externalSubject, provider.projectId), null);
    stage = "v2-pending-client-denied";
    assert.equal(await consumers.mayIssueClientToken(issuer, identity.externalSubject, web.clientId), false);
    stage = "v2-reconciliation";
    await tenants.activate(tenant.id, true);
    stage = "v2-ready-readiness";
    assert.deepEqual(await tenants.memberReadiness(tenant.id, member.id), { status: "ready" });
    stage = "v2-ready-grant";
    const grant = await prisma.tenantOidcGrant.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId: tenant.id, userId: member.id } },
    });
    assert.ok(grant.zitadelGrantId);
    await projects.verifyMemberGrant(identity.externalSubject, grant.zitadelGrantId, provider.projectId);
    stage = "v2-ready-allowed-client";
    assert.equal(await consumers.mayIssueClientToken(issuer, identity.externalSubject, web.clientId), true);
    stage = "v2-native-web-denied";
    assert.equal(await consumers.mayIssueNativeRpToken(issuer, identity.externalSubject, "web"), false);
    stage = "v2-native-cli-denied";
    assert.equal(await consumers.mayIssueNativeRpToken(issuer, identity.externalSubject, "cli"), false);
    stage = "v2-mcp-denied";
    assert.equal(await consumers.mayIssueMcpDcrToken(issuer, identity.externalSubject), false);
    console.log("PASS: SEC-03 genuine Login V2 first registration, verified SMTP, distinct owner, signed Action, real RP HTTP callback and PostgreSQL pending-to-ready reconciliation");
  } catch (error) {
    const safe = error instanceof Error && /^Real browser invitation failed: [a-z-]+ \([a-z0-9-]+; [A-Za-z0-9 -]+\)$/.test(error.message);
    throw new Error("Login V2 invitation " + stage + " failed" + (safe && error instanceof Error ? ": " + error.message : " (details withheld)"));
  } finally {
    try { await gate?.close(); } finally { await prisma.$disconnect(); }
  }
}

const selectedMain = process.argv.includes("--login-v2-invitation-only") ? mainLoginV2Invitation : main;
void selectedMain().catch(err => {
  console.error("BLOCKED: isolated tenant OIDC live integration failed:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
