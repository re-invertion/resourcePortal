import { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZitadelMemberGrantMissing, ZitadelTenantProjectService } from "./zitadel-tenant-project.service";

const values: Record<string, string> = {
  OIDC_ISSUER_URL: "https://auth.example.com",
  ZITADEL_MANAGEMENT_URL: "https://api.example.com",
  ZITADEL_MANAGEMENT_TOKEN: "test-secret",
  ZITADEL_ORGANIZATION_ID: "global-org",
};
const service = (overrides: Record<string, string> = {}) => new ZitadelTenantProjectService({
  get: (key: string) => ({ ...values, ...overrides })[key],
} as ConfigService);

const actionTarget = {
  id: "12345",
  endpoint: "https://rp.example.com/api/app-consumer-actions/preaccesstoken",
  signingKey: "a-signed-production-webhook-key-of-sufficient-length",
  payloadType: "PAYLOAD_TYPE_JSON",
  restWebhook: { interruptOnError: true },
};
const actionExecutions = {
  pagination: { totalResult: 1 },
  executions: [{
    condition: { function: { name: "preaccesstoken" } },
    targets: ["12345"],
  }],
};
const actionSettings = {
  RP_APP_CONSUMER_ACTIONS_V2_TARGET_ID: actionTarget.id,
  RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL: actionTarget.endpoint,
  RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY: actionTarget.signingKey,
};
function mockActions(target: unknown, executions: unknown) {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ target }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify(executions), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("ZITADEL tenant OIDC project security", () => {
  it("creates a per-tenant project with per-user role checks enabled", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "123456789" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(service().createProject("tenant-a")).resolves.toBe("123456789");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.example.com/management/v1/projects");
    expect(JSON.parse(init.body as string)).toMatchObject({
      name: "rp-tenant-tenant-a",
      projectRoleCheck: true,
      hasProjectCheck: true,
      projectRoleAssertion: true,
    });
    expect(init.headers).toMatchObject({ "x-zitadel-orgid": "global-org" });
  });

  it("recovers the exact pre-existing project after interrupted provisioning", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        result: [{ id: "123", name: "rp-tenant-tenant-a" }],
        details: { totalResult: "1" },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        project: { id: "123", projectRoleCheck: true, hasProjectCheck: true, state: "PROJECT_STATE_ACTIVE", details: { resourceOwner: "global-org" } },
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(service().findExistingProjectForTenant("tenant-a")).resolves.toBe("123");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("/projects/_search");
  });

  it("refuses ambiguous project ownership instead of creating duplicates", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      details: { totalResult: 2 },
      result: [
        { id: "123", name: "rp-tenant-tenant-a" },
        { id: "124", name: "rp-tenant-tenant-a" },
      ],
    }), { status: 200 })));
    await expect(service().findExistingProjectForTenant("tenant-a"))
      .rejects.toThrow("Ambiguous existing ZITADEL tenant project");
  });

  it("rejects projects with role checks disabled instead of silently enabling SSO", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      project: { id: "5", projectRoleCheck: false, hasProjectCheck: true },
    }), { status: 200 })));
    await expect(service().readProject("5")).rejects.toThrow(
      "security checks are not enabled",
    );
  });

  it("creates a role assignment only for the given project and user", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      userGrantId: "grant-1",
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(service().assignMember("zitadel-user", "project-7")).resolves.toBe("grant-1");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/users/zitadel-user/grants");
    expect(JSON.parse(init.body as string)).toEqual({
      projectId: "project-7", roleKeys: ["rp.tenant.member"],
    });
  });

  it("fails closed on provider errors without leaking tokens", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response('{"error":"secret"}', { status: 401 }),
    ));
    await expect(service().createProject("t")).rejects.toThrow("HTTP 401");
  });

  it("verifies exact live signed interrupting preaccesstoken binding before App User grants", async () => {
    const fetchMock = mockActions(actionTarget, actionExecutions);
    await expect(service(actionSettings).verifyAppConsumerActionsV2Gate()).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.example.com/v2/actions/targets/12345");
    expect(fetchMock.mock.calls[1][0]).toBe("https://api.example.com/v2/actions/executions/search");
    const [, executionRequest] = fetchMock.mock.calls[1] as [string, RequestInit];
    const [, targetRequest] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(executionRequest.body).toBe(JSON.stringify({ pagination: { limit: 100 } }));
    expect(targetRequest.headers).toMatchObject({ authorization: "Bearer test-secret" });
  });

  it.each([
    ["wrong target identifier", { ...actionTarget, id: "999" }, actionExecutions],
    ["wrong callback endpoint", { ...actionTarget, endpoint: "https://elsewhere.invalid/webhook" }, actionExecutions],
    ["wrong signing key", { ...actionTarget, signingKey: "a-previous-or-attacker-key-not-the-configured-one" }, actionExecutions],
    ["incorrect payload format", { ...actionTarget, payloadType: "PAYLOAD_TYPE_JWT" }, actionExecutions],
    ["noninterrupting webhook", { ...actionTarget, restWebhook: { interruptOnError: false } }, actionExecutions],
    ["nonblocking async target", { ...actionTarget, restWebhook: undefined, restAsync: {} }, actionExecutions],
    ["missing exact execution", actionTarget, { pagination: { totalResult: 0 }, executions: [] }],
    ["conflicting execution", actionTarget, { pagination: { totalResult: 2 },
      executions: [actionExecutions.executions[0], actionExecutions.executions[0]] }],
    ["extra target", actionTarget, { pagination: { totalResult: 1 },
      executions: [{ condition: { function: { name: "preaccesstoken" } }, targets: ["12345", "999"] }] }],
    ["wrong execution function", actionTarget, { pagination: { totalResult: 1 },
      executions: [{ condition: { function: { name: "preuserinfo" } }, targets: ["12345"] }] }],
    ["truncated search", actionTarget, { pagination: { totalResult: 2 },
      executions: [actionExecutions.executions[0]] }],
    ["missing response pagination", actionTarget, { executions: [actionExecutions.executions[0]] }],
  ])("fails closed on %s when verifying App Consumer token gate", async (_label, target, executions) => {
    mockActions(target, executions);
    await expect(service(actionSettings).verifyAppConsumerActionsV2Gate())
      .rejects.toThrow("execution binding not verified");
  });

  it("rejects invalid target references without calling ZITADEL management API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const settings of [
      { ...actionSettings, RP_APP_CONSUMER_ACTIONS_V2_TARGET_ID: "../other" },
      { ...actionSettings, RP_APP_CONSUMER_ACTIONS_V2_SIGNING_KEY: "short" },
      { ...actionSettings, RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL: "http://rp.example.com/api/app-consumer-actions/preaccesstoken" },
      { ...actionSettings, RP_APP_CONSUMER_ACTIONS_V2_CALLBACK_URL: "https://rp.example.com/api/app-consumer-actions/preaccesstoken?bypass=true" },
    ]) {
      await expect(service(settings).verifyAppConsumerActionsV2Gate())
        .rejects.toThrow("execution binding not verified");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the actual shared issuer, never fabricates per-tenant issuer", () => {
    expect(service().issuer).toBe("https://auth.example.com");
  });
  it("checks HTTPS issuer, PKCE discovery and signing JWKS before automatic activation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        issuer: "https://auth.example.com",
        jwks_uri: "https://auth.example.com/oauth/v2/keys",
        authorization_endpoint: "https://auth.example.com/oauth/v2/authorize",
        token_endpoint: "https://auth.example.com/oauth/v2/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        keys: [{ kid: "signing-1", kty: "RSA", use: "sig", alg: "RS256" }],
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(service().verifyIssuerSecurity()).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.map((call: [string]) => call[0])).toEqual([
      "https://auth.example.com/.well-known/openid-configuration",
      "https://auth.example.com/oauth/v2/keys",
    ]);
  });

  it("refuses untrusted JWKS origins without making a credential-leaking request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      issuer: "https://auth.example.com",
      jwks_uri: "https://malicious.example/keys",
      authorization_endpoint: "https://auth.example.com/oauth/v2/authorize",
      token_endpoint: "https://auth.example.com/oauth/v2/token",
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(service().verifyIssuerSecurity()).rejects.toThrow("issuer or PKCE metadata is invalid");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  const project = { id: "project-7", projectRoleCheck: true, hasProjectCheck: true,
    state: "PROJECT_STATE_ACTIVE", details: { resourceOwner: "global-org" } };
  const user = { id: "user-1", state: "USER_STATE_ACTIVE", details: { resourceOwner: "global-org" } };
  const grant = { id: "grant-1", userId: "user-1", projectId: "project-7",
    state: "USER_GRANT_STATE_ACTIVE", details: { resourceOwner: "global-org" }, roleKeys: ["rp.tenant.member"] };
  function mockGrantProof(overrides: { project?: unknown; user?: unknown; grant?: unknown; result?: unknown[] } = {}) {
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    const mock = vi.fn()
      .mockResolvedValueOnce(json({ project: overrides.project ?? project }))
      .mockResolvedValueOnce(json({ user: overrides.user ?? user }))
      .mockResolvedValueOnce(json({ userGrant: overrides.grant ?? grant }))
      .mockResolvedValueOnce(json({ details: { totalResult: (overrides.result ?? [grant]).length }, result: overrides.result ?? [grant] }));
    vi.stubGlobal("fetch", mock);
    return mock;
  }
  it("verifies native active identity, project owner and unique active direct member grant", async () => {
    mockGrantProof();
    await expect(service().verifyMemberGrant("user-1", "grant-1", "project-7")).resolves.toBeUndefined();
  });
  it.each([
    { project: { ...project, details: { resourceOwner: "foreign-org" } } },
    { project: { ...project, details: undefined } },
    { user: { ...user, details: { resourceOwner: "foreign-org" } } },
    { user: { ...user, details: undefined } },
    { user: { ...user, state: "USER_STATE_INACTIVE" } },
    { grant: { ...grant, userId: "other" } },
    { grant: { ...grant, projectId: "other" } },
    { grant: { ...grant, state: "USER_GRANT_STATE_INACTIVE" } },
    { grant: { ...grant, projectGrantId: "foreign-project-grant" } },
    { grant: { ...grant, roleKeys: ["rp.tenant.member", "admin"] } },
    { grant: { ...grant, roleKeys: "rp.tenant.member" } },
    { result: [grant, { ...grant, id: "duplicate" }] },
    { result: [] },
  ])("fails closed when upstream authorization evidence is invalid", async (overrides) => {
    mockGrantProof(overrides);
    await expect(service().verifyMemberGrant("user-1", "grant-1", "project-7")).rejects.toThrow();
  });
  it.each([204, 404, 403, 500])("distinguishes successful grant deletion from absence and failure: %s", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    const result = service().revokeMember("user-1", "grant-1");
    if (status === 204 || status === 404) await expect(result).resolves.toBe(status === 204);
    else await expect(result).rejects.toThrow();
  });

  it.each([404, 401, 403, 429, 500])("only exact grant HTTP 404 signals stale-ID recovery: %s", async status => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ project }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ user }), { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status })));
    const result = service().verifyMemberGrant("user-1", "grant-1", "project-7");
    if (status === 404) await expect(result).rejects.toBeInstanceOf(ZitadelMemberGrantMissing);
    else await expect(result).rejects.not.toBeInstanceOf(ZitadelMemberGrantMissing);
  });
  it.each([
    { id: "other-role", userId: "user-1", projectId: "project-7", roleKeys: ["different-role"] },
    { id: "extra-role", userId: "user-1", projectId: "project-7", roleKeys: ["rp.tenant.member", "admin"] },
    { id: "malformed-roles", userId: "user-1", projectId: "project-7", roleKeys: "rp.tenant.member" },
    { id: "unexpected-user", userId: "foreign", projectId: "project-7", roleKeys: ["rp.tenant.member"] },
    { id: "missing-project", userId: "user-1", roleKeys: ["rp.tenant.member"] },
  ])("never treats conflicting inventory as absence", async row => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      details: { totalResult: 1 }, result: [row],
    }), { status: 200 })));
    await expect(service().findExistingMemberGrant("user-1", "project-7")).rejects.toThrow();
  });
  it("retrieves a previously assigned tenant grant via the documented global ZITADEL search endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      details: { totalResult: 2 }, result: [
        { id: "foreign", userId: "user-1", projectId: "other", roleKeys: ["rp.tenant.member"] },
        { id: "existing", userId: "user-1", projectId: "project-7", roleKeys: ["rp.tenant.member"] },
      ],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(service().findExistingMemberGrant("user-1", "project-7")).resolves.toBe("existing");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.example.com/management/v1/users/grants/_search");
    const requestBody: unknown = JSON.parse(init.body as string);
    expect(requestBody).toMatchObject({ queries: [{ userIdQuery: { userId: "user-1" } }] });
  });

  it.each([
    {},
    { details: {}, result: [{ id: "unexpected" }] },
    { details: { totalResult: 1 }, result: [] },
    { details: { totalResult: "invalid" }, result: [] },
    { details: { totalResult: null }, result: [] },
    { details: { totalResult: false }, result: [] },
    { details: { totalResult: "" }, result: [] },
    { details: [], result: [] },
    { details: { totalResult: 0 }, result: null },
  ])("rejects malformed or inconsistent grant inventory", async (inventory) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(inventory), { status: 200 })));
    await expect(service().findExistingMemberGrant("user-1", "project-7")).rejects.toThrow();
  });

  it("accepts protobuf JSON empty grant inventory with details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ details: {} }), { status: 200 })));
    await expect(service().findExistingMemberGrant("user-1", "project-7")).resolves.toBeNull();
  });

  it("fails closed on an ambiguous or truncated ZITADEL membership grant search", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      details: { totalResult: 200 }, result: [{ id: "first", userId: "user-1", projectId: "project-7", roleKeys: ["rp.tenant.member"] }],
    }), { status: 200 })));
    await expect(service().findExistingMemberGrant("user-1", "project-7"))
      .rejects.toThrow("search is incomplete");
  });

});
