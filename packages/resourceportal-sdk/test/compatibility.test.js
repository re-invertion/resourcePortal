const test = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const { join, relative, resolve } = require("node:path");
const { ResourcePortalApiError, ResourcePortalClient } = require("..");

function jsonResponse(body = { ok: true }, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function recordingClient(options = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return options.responseFactory
      ? options.responseFactory(url, init)
      : jsonResponse();
  };
  const client = new ResourcePortalClient({
    apiUrl: "https://rp.example/api",
    token: "token",
    devUserId: "dev-user",
    correlationId: "corr-client",
    requestId: "req-client",
    fetchImpl,
  });
  return { calls, client };
}

function pathOf(call) {
  return new URL(call.url).pathname;
}

function controllerFiles(directory, root = directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return controllerFiles(path, root);
    if (!entry.name.endsWith(".controller.ts")) return [];
    return [relative(root, path).replaceAll("\\", "/")];
  });
}

test("classifies every API controller so new public surface cannot drift silently", () => {
  const apiRoot = resolve(__dirname, "../../resourceportal-api/src");
  const actual = controllerFiles(apiRoot).sort();
  const classified = [
    // Actions V2 callback is ZITADEL-to-RP and deliberately NOT an SDK route.
    "app-consumers/app-consumer-action.controller.ts",
    // Tenant-guarded App Consumer grant management is an explicit API surface.
    "app-consumers/app-consumers.controller.ts",
    // Tenant service-identity exact-client decision; never management data.
    "app-consumers/app-entitlement-verification.controller.ts",
    "app-groups/app-groups.controller.ts",
    "audit/audit.controller.ts",
    "audit/platform-audit.controller.ts",
    "auth/auth.controller.ts",
    "billing/platform-billing.controller.ts",
    "bug-reports/bug-reports.controller.ts",
    "bug-reports/platform-bug-reports.controller.ts",
    "domains/domains.controller.ts",
    "email/platform-email.controller.ts",
    "health/health.controller.ts",
    "identity-providers/identity-providers.controller.ts",
    "tenant-oidc/tenant-oidc.controller.ts",
    "tenant-oidc/platform-tenant-oidc.controller.ts",
    "identity-providers/platform-identity-providers.controller.ts",
    "internal/installer-enrollment.controller.ts",
    "mcp/admin-mcp.controller.ts",
    // Platform-admin-only MCP identity DCR diagnostics/reconcile (#585);
    // never an SDK route.
    "mcp/mcp-identity-registration-admin.controller.ts",
    "mcp/mcp-oauth-dcr.controller.ts",
    // Separate RP OAuth AS for MCP only: public registration, PKCE,
    // consent and revoke; no native SDK method may bypass user consent.
    "mcp/mcp-resource-oauth.controller.ts",
    "mcp/tenant-mcp.controller.ts",
    "network-egress/network-egress.controller.ts",
    "networking/networking.controller.ts",
    "networking/remote-lan-attachment.controller.ts",
    "oauth-applications/oauth-applications.controller.ts",
    "oauth-applications/platform-oauth-applications.controller.ts",
    "observability/observability.controller.ts",
    "operations/operations.controller.ts",
    "operations/platform-operations.controller.ts",
    "platform-dns/cloudflare-oauth.controller.ts",
    "platform-dns/platform-dns.controller.ts",
    "platform-infrastructure/platform-infrastructure.controller.ts",
    "platform-maintenance/platform-maintenance.controller.ts",
    "registries/registries.controller.ts",
    "resource-bot/platform-resource-bot.controller.ts",
    "resource-bot/tenant-resource-bot.controller.ts",
    "search/tenant-search.controller.ts",
    "service-identities/platform-service-identities.controller.ts",
    "service-identities/service-identities.controller.ts",
    "storage-backends/storage-backends.controller.ts",
    "tenants/platform-tenants.controller.ts",
    "tenants/tenants.controller.ts",
    "users/platform-users.controller.ts",
    "users/users.controller.ts",
    "volumes/volumes.controller.ts",
  ].sort();

  assert.deepEqual(actual, classified);
});

test("exposes every post-Stage-8 public management resource family", async () => {
  const { client, calls } = recordingClient();

  await client.platformBilling.listPriceLists();
  await client.platformBilling.usageSeries("tenant id", { bucket: "2h" });
  await client.platformTenants.list();
  await client.platformUsers.list();
  await client.platformResourceBot.get();
  await client.platformEmail.get();
  await client.resourceBot.status("tenant id");
  await client.platformDns.get();
  await client.platformNetworkEgress.get();
  await client.platformInfrastructure.getSwarmCluster();
  await client.storageBackends.list();
  await client.search.tenant("tenant id", "checkout", 15);
  await client.operations.list("tenant id");
  await client.networking.topology("tenant id");
  await client.networking.listNetworks("tenant id");
  await client.networking.listGates("tenant id");
  await client.platformMaintenance.get();
  await client.oauthApplications.list("tenant id");
  await client.platformOauthApplications.list();
  await client.serviceIdentities.list("tenant id");
  await client.platformServiceIdentities.list();
  await client.platformIdentityProviders.list();
  await client.health.ready();

  assert.deepEqual(
    calls.map(pathOf),
    [
      "/api/platform/billing/price-lists",
      "/api/platform/billing/usage-series",
      "/api/platform/tenants",
      "/api/platform/users",
      "/api/platform/resource-bot",
      "/api/platform/email",
      "/api/tenants/tenant%20id/resource-bot/status",
      "/api/platform/dns",
      "/api/platform/network-egress",
      "/api/platform/swarm-cluster",
      "/api/platform/storage-backends",
      "/api/tenants/tenant%20id/search",
      "/api/tenants/tenant%20id/operations",
      "/api/tenants/tenant%20id/networking/topology",
      "/api/tenants/tenant%20id/networking/networks",
      "/api/tenants/tenant%20id/networking/gates",
      "/api/platform/maintenance",
      "/api/tenants/tenant%20id/oauth-applications",
      "/api/platform/oauth-applications",
      "/api/tenants/tenant%20id/service-identities",
      "/api/platform/service-identities",
      "/api/platform/identity-providers",
      "/api/health/ready",
    ],
  );
});

test("uses canonical methods and bodies for representative mutations", async () => {
  const { client, calls } = recordingClient();

  await client.platformResourceBot.update({
    enabled: true,
    generationModel: "gpt-5.6-luna",
    embeddingModel: "text-embedding-3-small",
  });
  await client.platformResourceBot.validate();
  await client.platformEmail.update({
    enabled: true,
    host: "smtp.example.com",
    port: 587,
    mode: "STARTTLS",
    fromEmail: "noreply@example.com",
  });
  await client.platformEmail.validate();
  await client.platformEmail.test("admin@example.com");
  await client.resourceBot.updateSettings("tenant id", false);
  await client.resourceBot.ask("tenant id", { question: "How do domains work?" });
  await client.platformDns.update({ enabled: true });
  await client.platformDns.validate();
  await client.platformNetworkEgress.update(true);
  await client.platformInfrastructure.reconcileSwarmCluster();
  await client.platformInfrastructure.setRemoteLocationMaintenance("location id", true);
  await client.storageBackends.setMaintenance("backend id", false);
  await client.operations.retry("tenant id", "operation id");
  await client.platformMaintenance.set({ enabled: true, reason: "upgrade" });
  await client.oauthApplications.rotateCredentials("tenant id", "oauth id");
  await client.platformServiceIdentities.rotateCredentials("service id");
  await client.appGroups.validateManifest("tenant id", "kind: AppGroup");
  await client.appGroups.applyManifest("tenant id", "kind: AppGroup");
  await client.tenants.mcpSettings("tenant id");
  await client.tenants.updateMcpSettings("tenant id", {
    enabled: true,
    accessMode: "SelectedMembers",
    allowedMembershipIds: ["membership-id"],
  });

  assert.deepEqual(
    calls.map((call) => [call.init.method ?? "GET", pathOf(call)]),
    [
      ["PATCH", "/api/platform/resource-bot"],
      ["POST", "/api/platform/resource-bot/validate"],
      ["PATCH", "/api/platform/email"],
      ["POST", "/api/platform/email/validate"],
      ["POST", "/api/platform/email/test"],
      ["PATCH", "/api/tenants/tenant%20id/resource-bot/settings"],
      ["POST", "/api/tenants/tenant%20id/resource-bot/messages"],
      ["PATCH", "/api/platform/dns"],
      ["POST", "/api/platform/dns/validate"],
      ["PATCH", "/api/platform/network-egress"],
      ["POST", "/api/platform/swarm-cluster/reconcile"],
      ["PATCH", "/api/platform/remote-locations/location%20id/maintenance"],
      ["PATCH", "/api/platform/storage-backends/backend%20id/maintenance"],
      ["POST", "/api/tenants/tenant%20id/operations/operation%20id/retry"],
      ["PATCH", "/api/platform/maintenance"],
      ["POST", "/api/tenants/tenant%20id/oauth-applications/oauth%20id/rotate-credentials"],
      ["POST", "/api/platform/service-identities/service%20id/rotate-credentials"],
      ["POST", "/api/tenants/tenant%20id/app-groups/import/validate"],
      ["POST", "/api/tenants/tenant%20id/app-groups/import/apply"],
      ["GET", "/api/tenants/tenant%20id/mcp-settings"],
      ["PATCH", "/api/tenants/tenant%20id/mcp-settings"],
    ],
  );
  assert.equal(
    calls[0].init.body,
    JSON.stringify({
      enabled: true,
      generationModel: "gpt-5.6-luna",
      embeddingModel: "text-embedding-3-small",
    }),
  );
  assert.equal(
    calls[2].init.body,
    JSON.stringify({
      enabled: true,
      host: "smtp.example.com",
      port: 587,
      mode: "STARTTLS",
      fromEmail: "noreply@example.com",
    }),
  );
  assert.equal(calls[4].init.body, JSON.stringify({ recipient: "admin@example.com" }));
  assert.equal(calls[5].init.body, JSON.stringify({ enabled: false }));
  assert.equal(
    calls[6].init.body,
    JSON.stringify({ question: "How do domains work?" }),
  );
  assert.equal(calls[7].init.body, JSON.stringify({ enabled: true }));
  assert.equal(calls[9].init.body, JSON.stringify({ enabled: true }));
  assert.equal(calls[11].init.body, JSON.stringify({ enabled: true }));
  assert.equal(calls[12].init.body, JSON.stringify({ enabled: false }));
  assert.equal(
    calls[14].init.body,
    JSON.stringify({ enabled: true, reason: "upgrade" }),
  );
  assert.equal(calls[17].init.body, JSON.stringify({ yaml: "kind: AppGroup" }));
  assert.equal(calls[18].init.body, JSON.stringify({ yaml: "kind: AppGroup" }));
  assert.equal(
    calls[20].init.body,
    JSON.stringify({
      enabled: true,
      accessMode: "SelectedMembers",
      allowedMembershipIds: ["membership-id"],
    }),
  );
});


test("exposes app-scoped LAN Attachment API and revocation",async()=>{
  const {client,calls}=recordingClient();
  await client.networking.listLanAttachments("tenant id");
  await client.networking.createLanAttachment("tenant id",{
    gateId:"gate id",singleAppId:"app id",networkId:"network id",
    lanInterface:"eth1",lanCidr:"192.168.50.0/24",
  });
  await client.networking.updateLanAttachmentAddressing("tenant id","attachment id",{
    addressMode:"Static",staticAddress:"192.168.50.45/24",staticGateway:"192.168.50.1"
  });
  await client.networking.revokeLanAttachment("tenant id","attachment id");
  assert.deepEqual(calls.map(call=>[call.init.method,pathOf(call)]),[
    ["GET","/api/tenants/tenant%20id/networking/lan-attachments"],
    ["POST","/api/tenants/tenant%20id/networking/lan-attachments"],
    ["PATCH","/api/tenants/tenant%20id/networking/lan-attachments/attachment%20id/addressing"],
    ["DELETE","/api/tenants/tenant%20id/networking/lan-attachments/attachment%20id"],
  ]);
  assert.equal(calls[1].init.body,JSON.stringify({
    gateId:"gate id",singleAppId:"app id",networkId:"network id",
    lanInterface:"eth1",lanCidr:"192.168.50.0/24",
  }));
});

test("uses revisions and idempotency keys for Network topology mutations", async () => {
  const { client, calls } = recordingClient();

  await client.networking.attachApplication(
    "tenant id",
    "network id",
    {
      singleAppId: "app id",
      address: "10.240.10.10",
      expectedRevision: 7,
    },
    "idem-app",
  );
  await client.networking.detachApplication(
    "tenant id",
    "network id",
    "attachment id",
    8,
    "idem-detach",
  );
  assert.deepEqual(
    calls.map((call) => [call.init.method, pathOf(call)]),
    [
      ["POST", "/api/tenants/tenant%20id/networking/networks/network%20id/attachments"],
      ["DELETE", "/api/tenants/tenant%20id/networking/networks/network%20id/attachments/attachment%20id"],
    ],
  );
  assert.equal(new URL(calls[1].url).searchParams.get("revision"), "8");
  assert.equal(new Headers(calls[0].init.headers).get("idempotency-key"), "idem-app");
  assert.equal(new Headers(calls[1].init.headers).get("idempotency-key"), "idem-detach");
  assert.equal(
    calls[0].init.body,
    JSON.stringify({
      singleAppId: "app id",
      address: "10.240.10.10",
      expectedRevision: 7,
    }),
  );
});

test("serializes audit filters and supports text audit export", async () => {
  let responseIndex = 0;
  const { client, calls } = recordingClient({
    responseFactory: () => {
      responseIndex += 1;
      if (responseIndex === 1) return jsonResponse({ items: [] });
      return new Response("id,action\n1,DEPLOY\n", {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      });
    },
  });

  await client.auditLog.list("tenant id", {
    action: "DEPLOY",
    actor: "user@example.com",
    correlationId: "corr filter",
    limit: 25,
  });
  const exported = await client.auditLog.export("tenant id", {
    action: "DEPLOY",
    format: "csv",
  });

  const listUrl = new URL(calls[0].url);
  assert.equal(listUrl.pathname, "/api/tenants/tenant%20id/audit-log");
  assert.equal(listUrl.searchParams.get("action"), "DEPLOY");
  assert.equal(listUrl.searchParams.get("actor"), "user@example.com");
  assert.equal(listUrl.searchParams.get("correlationId"), "corr filter");
  assert.equal(listUrl.searchParams.get("limit"), "25");

  const exportUrl = new URL(calls[1].url);
  assert.equal(exportUrl.pathname, "/api/tenants/tenant%20id/audit-log/export");
  assert.equal(exportUrl.searchParams.get("format"), "csv");
  assert.equal(exported, "id,action\n1,DEPLOY\n");
});

test("returns Prometheus metrics as text instead of parsing JSON", async () => {
  const { client } = recordingClient({
    responseFactory: () =>
      new Response("resourceportal_up 1\n", {
        status: 200,
        headers: {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
        },
      }),
  });

  assert.equal(await client.metrics.get(), "resourceportal_up 1\n");
});

test("propagates client and request correlation identifiers", async () => {
  const { client, calls } = recordingClient();

  await client.account.me();
  await client.request("/auth/me", {
    correlationId: "corr-override",
    requestId: "req-override",
  });

  const firstHeaders = new Headers(calls[0].init.headers);
  assert.equal(firstHeaders.get("x-correlation-id"), "corr-client");
  assert.equal(firstHeaders.get("x-request-id"), "req-client");

  const secondHeaders = new Headers(calls[1].init.headers);
  assert.equal(secondHeaders.get("x-correlation-id"), "corr-override");
  assert.equal(secondHeaders.get("x-request-id"), "req-override");
});

test("exposes structured API error metadata", async () => {
  const { client } = recordingClient({
    responseFactory: () =>
      jsonResponse(
        {
          error: {
            code: "OPERATION_CONFLICT",
            message: "Operation conflict",
            statusCode: 409,
            requestId: "request-from-body",
            details: { operationId: "op-1" },
          },
        },
        {
          status: 409,
          headers: { "x-correlation-id": "correlation-from-header" },
        },
      ),
  });

  await assert.rejects(
    () => client.account.me(),
    (error) => {
      assert.ok(error instanceof ResourcePortalApiError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "OPERATION_CONFLICT");
      assert.deepEqual(error.details, { operationId: "op-1" });
      assert.equal(error.requestId, "request-from-body");
      assert.equal(error.correlationId, "correlation-from-header");
      return true;
    },
  );
});
test("NVIDIA GPU SDK limits all operations to tenant API and uses exact UUID", async () => {
  const { client, calls } = recordingClient();
  const tenantId = "22222222-2222-4222-8222-222222222222";
  const groupId = "33333333-3333-4333-8333-333333333333";
  const appId = "44444444-4444-4444-8444-444444444444";
  const uuid = "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  await client.apps.listGpuDevices(tenantId);
  await client.apps.allocateGpu(tenantId, groupId, appId, uuid);
  assert.equal(pathOf(calls[0]), "/api/tenants/" + tenantId + "/app-groups/gpu-devices");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(pathOf(calls[1]), "/api/tenants/" + tenantId +
    "/app-groups/" + groupId + "/single-apps/" + appId + "/gpu-allocation");
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.body, JSON.stringify({ gpuUuid: uuid }));
});
