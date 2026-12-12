import { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpOAuthDcrService } from "./mcp-oauth-dcr.service";

const originalFetch = global.fetch;

function appRow(applicationId = "app-1", clientId = "client-1", projectId = "dcr-project") {
  return {
    applicationId, projectId, state: "APPLICATION_STATE_ACTIVE",
    oidcConfiguration: {
      clientId, responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
      grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE", "OIDC_GRANT_TYPE_REFRESH_TOKEN"],
    },
  };
}

function exactApp(clientId = "client-1", applicationId = "app-1", projectId = "dcr-project") {
  return Response.json({ pagination: { totalResult: "1", appliedLimit: "2" },
    applications: [appRow(applicationId, clientId, projectId)] });
}


function validRegistration() {
  return {
    redirect_uris: ["http://127.0.0.1:34567/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

function service() {
  return new McpOAuthDcrService({
    get: vi.fn((key: string) =>
      ({
        ZITADEL_INTERNAL_URL: "http://zitadel:8080",
        OIDC_ISSUER_URL: "https://auth.resource-portal.test",
        ZITADEL_MANAGEMENT_TOKEN: "management-token",
      })[key],
    ),
  } as unknown as ConfigService);
}

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("McpOAuthDcrService redirect policy (#567)", () => {
  it.each([
    ["non-loopback HTTP", { ...validRegistration(), redirect_uris: ["http://client.example.test/callback"] }],
    ["unregistered hosted HTTPS", { ...validRegistration(), redirect_uris: ["https://client.example.test/callback"] }],
    ["wildcard host", { ...validRegistration(), redirect_uris: ["https://*.example.test/callback"] }],
    ["userinfo", { ...validRegistration(), redirect_uris: ["https://user@client.example.test/callback"] }],
    ["fragment", { ...validRegistration(), redirect_uris: ["http://127.0.0.1:34567/callback#frag"] }],
    ["duplicate", { ...validRegistration(), redirect_uris: ["http://127.0.0.1:34567/cb", "http://127.0.0.1:34567/cb"] }],
    ["empty redirects", { ...validRegistration(), redirect_uris: [] }],
    ["too many redirects", { ...validRegistration(), redirect_uris: Array.from({ length: 5 }, (_, i) => `http://127.0.0.1:${34000 + i}/cb`) }],
    ["confidential client", { ...validRegistration(), token_endpoint_auth_method: "client_secret_basic" }],
    ["client credentials", { ...validRegistration(), grant_types: ["client_credentials"] }],
    ["implicit response", { ...validRegistration(), response_types: ["token"] }],
    ["non-object", []],
  ])("rejects %s before contacting ZITADEL", async (_title, metadata) => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as typeof fetch;
    const result = await service().register(metadata);
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ error: "invalid_client_metadata" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts native loopback and legacy ChatGPT callbacks", async () => {
    for (const redirect of [
      "http://127.0.0.1:34567/callback",
      "http://[::1]:34567/callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ]) {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      );
      global.fetch = fetchMock as typeof fetch;
      const result = await service().register({
        ...validRegistration(), redirect_uris: [redirect],
      });
      expect(result.status).toBe(400);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("accepts an exact deployment pre-registered redirect and nothing beyond it", async () => {
    const config = {
      get: vi.fn((key: string) => ({
        ZITADEL_INTERNAL_URL: "http://zitadel:8080",
        OIDC_ISSUER_URL: "https://auth.resource-portal.test",
        RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS:
          JSON.stringify(["https://agent.example.test/api/mcp/oauth/callback"]),
      })[key]),
    } as unknown as ConfigService;
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
    );
    global.fetch = fetchMock as typeof fetch;
    await new McpOAuthDcrService(config).register({
      ...validRegistration(),
      redirect_uris: ["https://agent.example.test/api/mcp/oauth/callback"],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    const rejected = await new McpOAuthDcrService(config).register({
      ...validRegistration(),
      redirect_uris: ["https://agent.example.test/api/mcp/oauth/callback/extra"],
    });
    expect(rejected.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("McpOAuthDcrService", () => {
  it("respects bounded operator-configured request timeouts", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
    );
    global.fetch = fetchMock as typeof fetch;
    const config = { get: vi.fn((key: string) => ({
      ZITADEL_INTERNAL_URL: "http://zitadel:8080",
      OIDC_ISSUER_URL: "https://auth.resource-portal.test",
      ZITADEL_DCR_REQUEST_TIMEOUT_MS: "1250",
      ZITADEL_DCR_REGISTRATION_TIMEOUT_MS: "5000",
    })[key]) } as unknown as ConfigService;
    await new McpOAuthDcrService(config).register(validRegistration());
    expect(timeout).toHaveBeenCalledWith(expect.any(Number));
    expect(timeout.mock.calls[0]?.[0]).toBeGreaterThan(0);
    expect(timeout.mock.calls[0]?.[0]).toBeLessThanOrEqual(1250);
  });

  it("aborts an actually stalled upstream DCR request within the configured bound", async () => {
    const fetchMock = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = options.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(new DOMException("request timed out", "TimeoutError")), { once: true });
    }));
    global.fetch = fetchMock as typeof fetch;
    const config = { get: vi.fn((key: string) => ({
      ZITADEL_INTERNAL_URL: "http://zitadel:8080",
      OIDC_ISSUER_URL: "https://auth.resource-portal.test",
      ZITADEL_DCR_REQUEST_TIMEOUT_MS: "500",
      ZITADEL_DCR_REGISTRATION_TIMEOUT_MS: "5000",
    })[key]) } as unknown as ConfigService;
    const started = Date.now();
    await expect(new McpOAuthDcrService(config).register(validRegistration())).rejects.toThrow(
      "ZITADEL OAuth client registration may have been accepted",
    );
    expect(Date.now() - started).toBeLessThan(2500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed on invalid timeout configuration before any upstream request", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as typeof fetch;
    const config = { get: vi.fn((key: string) => ({
      ZITADEL_INTERNAL_URL: "http://zitadel:8080",
      ZITADEL_DCR_REQUEST_TIMEOUT_MS: "never",
    })[key]) } as unknown as ConfigService;
    await expect(new McpOAuthDcrService(config).register(validRegistration())).rejects.toThrow(
      "ZITADEL_DCR_REQUEST_TIMEOUT_MS must be a positive integer",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the v2 partial application update so JWT conversion preserves public-client OAuth settings", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            client_id: "client-1",
            registration_access_token: "registration-token",
            registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/client-1",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ details: { totalResult: 1 }, result: [{ id: "dcr-project", name: "ZITADEL DCR" }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(exactApp())
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    global.fetch = fetchMock as typeof fetch;

    const result = await service().register(
      {
        client_name: "ChatGPT",
        redirect_uris: ["https://chatgpt.com/connector/oauth/example"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      undefined,
    );

    expect(result.status).toBe(201);
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      "http://zitadel:8080/zitadel.application.v2.ApplicationService/UpdateApplication",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          applicationId: "app-1",
          projectId: "dcr-project",
          oidcConfiguration: {
            responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
            grantTypes: [
              "OIDC_GRANT_TYPE_AUTHORIZATION_CODE",
              "OIDC_GRANT_TYPE_REFRESH_TOKEN",
            ],
            accessTokenType: "OIDC_TOKEN_TYPE_JWT",
          },
        }),
      }),
    );
    const managementOptions = fetchMock.mock.calls[3]?.[1] as RequestInit;
    expect(managementOptions.headers).toMatchObject({
      "connect-protocol-version": "1",
      "x-zitadel-instance-host": "auth.resource-portal.test",
      "x-zitadel-public-host": "auth.resource-portal.test",
    });
    expect(managementOptions.headers).not.toHaveProperty("x-zitadel-orgid");
  });

  it.each([100, 2_001, 50_000])("converts an exact client in a shared inventory of %i applications without scanning it", async (inventorySize) => {
    const clientId = "target-client";
    const fetchMock = vi.fn((url: string, options: RequestInit) => {
      if (url.endsWith("/oauth/v2/register")) return Promise.resolve(Response.json({
        client_id: clientId, registration_access_token: "registration-token",
        registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/" + clientId,
      }, { status: 201 }));
      if (url.endsWith("/projects/_search")) return Promise.resolve(Response.json({
        details: { totalResult: 1 }, result: [{ id: "dcr-project", name: "ZITADEL DCR" }],
      }));
      if (url.endsWith("/apps/_search")) return Promise.resolve(Response.json({
        details: { totalResult: inventorySize }, result: [],
      }));
      if (url.endsWith("/ListApplications")) {
        expect(options.headers).toMatchObject({ "connect-protocol-version": "1" });
        expect(JSON.parse(options.body as string) as unknown).toEqual({
          pagination: { limit: 2 },
          filters: [{ projectIdFilter: { projectId: "dcr-project" } }, { clientIdFilter: { clientId } }],
        });
        return Promise.resolve(exactApp(clientId, "target-app"));
      }
      expect(url).toBe("http://zitadel:8080/zitadel.application.v2.ApplicationService/UpdateApplication");
      expect(JSON.parse(options.body as string) as unknown).toMatchObject({
        projectId: "dcr-project", applicationId: "target-app",
        oidcConfiguration: { accessTokenType: "OIDC_TOKEN_TYPE_JWT" },
      });
      return Promise.resolve(Response.json({}));
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(service().register(validRegistration())).resolves.toMatchObject({ status: 201 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/apps/_search"))).toBe(false);
  });

  it.each([
    { title: "duplicate", total: 2, rows: [appRow(), appRow("second-app")] },
    { title: "truncated duplicate", total: 2, rows: [appRow()] },
    { title: "missing total", total: undefined, rows: [appRow()] },
    { title: "malformed total", total: "1e0", rows: [appRow()] },
    { title: "missing application", total: 1, rows: [] },
    { title: "foreign project", total: 1, rows: [{ ...appRow(), projectId: "foreign-project" }] },
    { title: "foreign client", total: 1, rows: [{ ...appRow(), oidcConfiguration: { ...appRow().oidcConfiguration, clientId: "foreign-client" } }] },
    { title: "inactive client", total: 1, rows: [{ ...appRow(), state: "APPLICATION_STATE_INACTIVE" }] },
    { title: "missing id", total: 1, rows: [{ ...appRow(), applicationId: "" }] },
    { title: "malformed grant types", total: 1, rows: [{ ...appRow(), oidcConfiguration: { ...appRow().oidcConfiguration, grantTypes: [42] } }] },
  ])("never updates an ambiguous or malformed exact result: $title", async ({ total, rows }) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        client_id: "client-1", registration_access_token: "sensitive-token",
        registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/client-1",
      }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({
        details: { totalResult: 1 }, result: [{ id: "dcr-project", name: "ZITADEL DCR" }],
      }))
      .mockResolvedValueOnce(Response.json({ pagination: { totalResult: total }, applications: rows }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;
    await expect(service().register(validRegistration())).rejects.toThrow("ZITADEL DCR application");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenNthCalledWith(4,
      "http://zitadel:8080/oauth/v2/register/client-1",
      expect.objectContaining({ method: "DELETE", redirect: "error" }));
    expect(fetchMock).toHaveBeenNthCalledWith(5,
      "http://zitadel:8080/oauth/v2/register/client-1",
      expect.objectContaining({ method: "GET", redirect: "error" }));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("UpdateApplication"))).toBe(false);
  });

  it("fails closed and rolls back when ZITADEL lists ambiguous DCR projects", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        client_id: "client-1",
        registration_access_token: "registration-token",
        registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/client-1",
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        details: { totalResult: 2 },
        result: [{ id: "dcr-project", name: "ZITADEL DCR" }],
      })))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;

    await expect(service().register(validRegistration())).rejects.toThrow("DCR project search was ambiguous");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      "http://zitadel:8080/oauth/v2/register/client-1",
    );
    const options = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(JSON.parse((options.body as string)) as unknown).toMatchObject({
      queries: [{ nameQuery: { name: "ZITADEL DCR" } }],
    });
  });

  it("retries protobuf zero exact results until the newly registered client is projected", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        client_id: "eventual-client", registration_access_token: "registration-token",
        registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/eventual-client",
      }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({
        details: { totalResult: 1 }, result: [{ id: "dcr-project", name: "ZITADEL DCR" }],
      }))
      .mockResolvedValueOnce(Response.json({ pagination: { appliedLimit: "2" } }))
      .mockResolvedValueOnce(exactApp("eventual-client", "eventual-app"))
      .mockResolvedValueOnce(Response.json({}));
    global.fetch = fetchMock as typeof fetch;
    await expect(service().register(validRegistration())).resolves.toMatchObject({ status: 201 });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(fetchMock.mock.calls[3]?.[0]);
    const firstLookup = fetchMock.mock.calls[2]?.[1] as RequestInit;
    const secondLookup = fetchMock.mock.calls[3]?.[1] as RequestInit;
    expect(firstLookup.body).toEqual(secondLookup.body);
  });

  it("does not leak internal URLs or credentials when the upstream connection fails", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(
      new TypeError("connect failed to http://zitadel:8080 with token sensitive-secret"),
    );
    global.fetch = fetchMock as typeof fetch;
    let thrown: unknown;
    try {
      await service().register(validRegistration());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeDefined();
    expect(String(thrown)).toContain("ZITADEL OAuth client registration may have been accepted");
    expect(String(thrown)).not.toContain("sensitive-secret");
    expect(String(thrown)).not.toContain("http://zitadel:8080");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes DCR validation errors through without management mutations", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_client_metadata" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    global.fetch = fetchMock as typeof fetch;

    const result = await service().register(validRegistration(), undefined);

    expect(result.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("redacts malformed management JSON and compensates a registered DCR client", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        client_id: "client-1",
        registration_access_token: "sensitive-registration-token",
        registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/client-1",
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(
        '{"details":"secret-management-response", malformed', { status: 200 },
      ))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;
    let failure: unknown;
    try { await service().register(validRegistration()); } catch (error) {
      failure = error && typeof error === "object" && "getResponse" in error
        ? (error as { getResponse: () => unknown }).getResponse() : error;
    }
    expect(JSON.stringify(failure)).toContain("ZITADEL DCR management response was invalid");
    expect(JSON.stringify(failure)).not.toContain("secret-management-response");
    expect(JSON.stringify(failure)).not.toContain("sensitive-registration-token");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock).toHaveBeenNthCalledWith(3,
      "http://zitadel:8080/oauth/v2/register/client-1",
      expect.objectContaining({ method: "DELETE" }));
  });

  it("removes a just-created DCR client when the JWT compatibility update fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            client_id: "client-1",
            registration_access_token: "registration-token",
            registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/client-1",
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ details: { totalResult: 1 }, result: [{ id: "dcr-project", name: "ZITADEL DCR" }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(exactApp())
      .mockResolvedValueOnce(new Response("{}", { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;

    await expect(service().register(validRegistration(), undefined)).rejects.toThrow(
      "ZITADEL DCR compatibility update failed with HTTP 500",
    );

    expect(fetchMock).toHaveBeenNthCalledWith(
      5,
      "http://zitadel:8080/oauth/v2/register/client-1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});
describe("MCP DCR bounded response and deadline (#213)", () => {
  it("identifies uncertain upstream registration after an oversized 201 response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("A".repeat(1_048_577), { status: 201 }));
    global.fetch = fetchMock as typeof fetch;
    let failure: unknown;
    try { await service().register(validRegistration()); } catch (error) {
      failure = error && typeof error === "object" && "getResponse" in error
        ? (error as { getResponse: () => unknown }).getResponse() : error;
    }
    expect(failure).toMatchObject({ code: "DCR_REGISTRATION_OUTCOME_UNCERTAIN" });
    expect(JSON.stringify(failure)).not.toContain("A".repeat(100));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports malformed successful DCR response as requiring manual reconciliation", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(
      "not-json-with-secret-registration-credential", { status: 201 },
    ));
    global.fetch = fetchMock as typeof fetch;
    let failure: unknown;
    try { await service().register(validRegistration()); } catch (error) {
      failure = error && typeof error === "object" && "getResponse" in error
        ? (error as { getResponse: () => unknown }).getResponse() : error;
    }
    expect(failure).toMatchObject({ code: "DCR_REGISTRATION_OUTCOME_UNCERTAIN" });
    expect(JSON.stringify(failure)).not.toContain("secret-registration-credential");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([
    undefined, null, {}, [], 42, "", "nested/invalid", "x".repeat(129),
  ])("fails closed on a malformed successful client_id (%s) without management or DELETE", async (id) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      client_id: id,
      registration_access_token: "registration-secret-never-used",
      registration_client_uri: "https://auth.resource-portal.test/oauth/v2/register/valid-id",
    }), { status: 201 }));
    global.fetch = fetchMock as typeof fetch;
    let error: unknown;
    try { await service().register(validRegistration()); } catch (cause) {
      error = cause && typeof cause === "object" && "getResponse" in cause
        ? (cause as { getResponse: () => unknown }).getResponse() : cause;
    }
    expect(error).toMatchObject({ code: "DCR_REGISTRATION_OUTCOME_UNCERTAIN" });
    expect(JSON.stringify(error)).not.toContain("registration-secret-never-used");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not await an upstream stream cancellation that never resolves after oversized HTTP 201", async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(1_048_577)); },
      cancel() {
        cancellations += 1;
        return new Promise<void>(() => {}); // hostile or broken upstream cancel
      },
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(body, { status: 201 }));
    global.fetch = fetchMock as typeof fetch;
    const start = Date.now();
    let error: unknown;
    try { await service().register(validRegistration()); } catch (cause) {
      error = cause && typeof cause === "object" && "getResponse" in cause
        ? (cause as { getResponse: () => unknown }).getResponse() : cause;
    }
    expect(error).toMatchObject({ code: "DCR_REGISTRATION_OUTCOME_UNCERTAIN" });
    expect(Date.now() - start).toBeLessThan(1500);
    expect(cancellations).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("provides AbortSignals on the registration and management requests", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ client_id: "c" }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ details: { totalResult: 1 }, result: [{ id: "p", name: "ZITADEL DCR" }] })))
      .mockResolvedValueOnce(exactApp("c", "app", "p"))
      .mockResolvedValueOnce(new Response("{}"));
    global.fetch = fetchMock as typeof fetch;
    await service().register(validRegistration());
    for (const call of fetchMock.mock.calls) {
      const options = call[1] as RequestInit | undefined;
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
  });
});


describe("DCR partial registration compensation (#213)", () => {
  function registration(uri = "https://auth.resource-portal.test/oauth/v2/register/client-1") {
    return new Response(JSON.stringify({
      client_id: "client-1",
      registration_access_token: "sensitive-registration-token",
      registration_client_uri: uri,
    }), { status: 201 });
  }

  async function partialRegistrationResponse(fetchMock: ReturnType<typeof vi.fn>) {
    global.fetch = fetchMock as typeof fetch;
    try {
      await service().register(validRegistration());
      throw new Error("Expected DCR partial-registration failure");
    } catch (cause) {
      const response = cause && typeof cause === "object" && "getResponse" in cause
        ? (cause as { getResponse: () => unknown }).getResponse() : cause;
      expect(response).toMatchObject({
        code: "DCR_PARTIAL_REGISTRATION",
        clientId: "client-1",
      });
      expect(JSON.stringify(response)).not.toContain("sensitive-registration-token");
      expect(JSON.stringify(response)).not.toContain("management-token");
      expect(JSON.stringify(response)).toContain("manual reconciliation");
    }
  }

  it("reports the partial client when rollback DELETE returns HTTP 503", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe("http://zitadel:8080/oauth/v2/register/client-1");
    expect((fetchMock.mock.calls[2][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it("reports partial state when upstream DELETE fails with a network error", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockRejectedValueOnce(new TypeError("connection reset"));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("never forwards rollback bearer to a different HTTP hostname despite tolerated issuer-host HTTP metadata", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration("http://attacker.invalid/oauth/v2/register/client-1"))
      .mockResolvedValueOnce(new Response("{}", { status: 503 }));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never deletes a different DCR client when the rollback metadata client ID disagrees", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration("https://auth.resource-portal.test/oauth/v2/register/another-client"))
      .mockResolvedValueOnce(new Response("{}", { status: 503 }));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => (call[1] as RequestInit).method))
      .toEqual(["POST", "POST"]);
  });

  it("does not send registration bearer to a rollback URI outside the DCR endpoint", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration("https://auth.resource-portal.test/management/v1/projects/_search"))
      .mockResolvedValueOnce(new Response("{}", { status: 503 }));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sanitizes an unexpected upstream management exception after confirmed DELETE", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockRejectedValueOnce(new Error("Transport failure: Bearer private-management-secret at http://zitadel:8080"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;
    let failure: unknown;
    try { await service().register(validRegistration()); } catch (error) {
      failure = error && typeof error === "object" && "getResponse" in error
        ? (error as { getResponse: () => unknown }).getResponse() : error;
    }
    expect(JSON.stringify(failure)).toContain("ZITADEL DCR upstream request unavailable or timed out");
    expect(JSON.stringify(failure)).not.toContain("private-management-secret");
    expect(JSON.stringify(failure)).not.toContain("http://zitadel:8080");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://zitadel:8080/oauth/v2/register/client-1");
  });

  it("keeps the original compatibility error after confirmed rollback success", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;
    await expect(service().register(validRegistration())).rejects.toThrow("compatibility update failed with HTTP 503");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it("waits for projected client removal after an acknowledged DELETE204", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    global.fetch = fetchMock as typeof fetch;
    await expect(service().register(validRegistration())).rejects.toThrow("compatibility update failed with HTTP 503");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const index of [3, 4]) {
      expect(fetchMock.mock.calls[index]?.[0]).toBe("http://zitadel:8080/oauth/v2/register/client-1");
      const options = fetchMock.mock.calls[index]?.[1] as RequestInit;
      expect(options.method).toBe("GET");
      expect(options.redirect).toBe("error");
      expect((options.headers as Record<string, string>).authorization).toBe("Bearer sensitive-registration-token");
      expect(options.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("never treats a denied scoped registration bearer as proof of client deletion", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect((fetchMock.mock.calls[3]?.[1] as RequestInit).method).toBe("GET");
  });

  it("never treats an unavailable read projection as proof of client deletion", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await partialRegistrationResponse(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

});
