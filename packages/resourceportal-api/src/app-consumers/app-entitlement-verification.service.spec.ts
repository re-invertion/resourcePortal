import { Logger, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "@nestjs/config";
import { AppEntitlementVerificationService } from "./app-entitlement-verification.service";
import { AppConsumersService } from "./app-consumers.service";

const tenantId = "11111111-1111-4111-8111-111111111111";
const foreignTenantId = "99999999-9999-4999-8999-999999999999";
const issuer = "https://zitadel.test";
const caller = {
  id: "si-1", tenantId, name: "Atlas HA integration", status: "Active" as const,
  zitadelUserId: "9001", clientId: "si-client",
};

function fixture() {
  const providerA = { issuer, zitadelProjectId: "proj-a", enabled: true, status: "Active" };
  const providerB = { issuer, zitadelProjectId: "proj-b", enabled: true, status: "Active" };
  const tenants: Record<string, unknown> = {
    [tenantId]: { status: "Active", tenantOidcProvider: providerA },
    [foreignTenantId]: { status: "Active", tenantOidcProvider: providerB },
  };
  const apps = [
    { id: "app-atlas", clientId: "client-atlas", tenantId, zitadelProjectId: "proj-a" },
    { id: "app-ha", clientId: "client-ha", tenantId, zitadelProjectId: "proj-a" },
    { id: "app-foreign", clientId: "client-foreign", tenantId: foreignTenantId, zitadelProjectId: "proj-b" },
  ].map((app) => ({ ...app, tenant: tenants[app.tenantId] }));
  const identities = [
    { userId: "user-ha-only", externalSubject: "1001", status: "Active" },
    { userId: "user-both", externalSubject: "1002", status: "Active" },
    { userId: "user-inactive", externalSubject: "1003", status: "Suspended" },
  ].map((row) => ({
    issuer, externalSubject: row.externalSubject, userId: row.userId,
    providerType: "zitadel", identityProviderId: null, user: { status: row.status },
  }));
  const grants = [
    { userId: "user-ha-only", oauthApplicationId: "app-ha", enabled: true },
    { userId: "user-both", oauthApplicationId: "app-ha", enabled: true },
    { userId: "user-both", oauthApplicationId: "app-atlas", enabled: true },
    { userId: "user-inactive", oauthApplicationId: "app-ha", enabled: true },
  ];
  const memberships = [
    { id: "m-ha", userId: "user-ha-only", tenantId, status: "Active", roles: [{ roleId: "sso-login" }] },
    { id: "m-both", userId: "user-both", tenantId, status: "Active", roles: [{ roleId: "sso-login" }] },
    { id: "m-inactive", userId: "user-inactive", tenantId, status: "Active", roles: [{ roleId: "sso-login" }] },
  ];
  const prisma = {
    oAuthApplication: {
      findUnique: vi.fn((args: { where: { clientId: string } }) =>
        Promise.resolve(apps.find((app) => app.clientId === args.where.clientId) ?? null)),
    },
    userIdentity: {
      findUnique: vi.fn((args: { where: { issuer_externalSubject: { issuer: string; externalSubject: string } } }) => {
        const where = args.where.issuer_externalSubject;
        return Promise.resolve(identities.find((row) => row.issuer === where.issuer &&
          row.externalSubject === where.externalSubject) ?? null);
      }),
    },
    tenantMembership: {
      findUnique: vi.fn((args: {
        where: { userId_tenantId: { userId: string; tenantId: string } };
        include?: { appGrants?: { where?: { oauthApplicationId: string; enabled: boolean } } };
      }) => {
        const where = args.where.userId_tenantId;
        const membership = memberships.find((row) => row.userId === where.userId &&
          row.tenantId === where.tenantId);
        if (!membership) return Promise.resolve(null);
        const grantWhere = args.include?.appGrants?.where;
        const appGrants = grants
          .filter((grant) => grant.userId === membership.userId)
          .filter((grant) => grantWhere
            ? grant.oauthApplicationId === grantWhere.oauthApplicationId &&
              grant.enabled === grantWhere.enabled
            : true)
          .map((grant, index) => ({ id: `grant-${membership.id}-${index}` }));
        return Promise.resolve({ ...membership, groupMemberships: [], appGrants });
      }),
    },
  };
  const tokens = new Map<string, Record<string, unknown>>();
  const oidc = {
    verifyTenantIdentityAssertion: vi.fn((token: string) => {
      const claims = tokens.get(token);
      if (!claims || claims.iss !== issuer) {
        return Promise.reject(new UnauthorizedException("OIDC user assertion is invalid"));
      }
      return Promise.resolve(claims);
    }),
  };
  const rateLimit = {
    consumeWithPolicy: vi.fn().mockResolvedValue({
      allowed: true, limit: 120, remaining: 119, resetAt: Date.now() + 60_000, retryAfterSeconds: 0,
    }),
  };
  const config = {
    get: vi.fn((key: string) => (key === "OIDC_ISSUER_URL" ? issuer : undefined)),
  };
  const consumers = new AppConsumersService(prisma as never);
  const svc = new AppEntitlementVerificationService(
    config as unknown as ConfigService,
    prisma as never,
    consumers,
    oidc as never,
    rateLimit as never,
  );
  const tokenFor = (
    subject: string,
    clientId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const token = `assertion-${subject}-${clientId}-${tokens.size}`;
    tokens.set(token, {
      iss: issuer, sub: subject, aud: [clientId, "proj-a"], azp: clientId,
      exp: Math.floor(Date.now() / 1000) + 300, ...extra,
    });
    return token;
  };
  return { svc, prisma, oidc, rateLimit, tokens, tokenFor, grants };
}

describe("app-scoped entitlement verification (#576)", () => {
  it("HA-only user cannot use Atlas through either interface but retains HA", async () => {
    const f = fixture();
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1001", "client-ha"),
    })).resolves.toEqual({ authorized: false });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1001", "client-atlas"),
    })).resolves.toEqual({ authorized: false });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-ha", assertion: f.tokenFor("1001", "client-ha"),
    })).resolves.toEqual({ authorized: true, principal: { id: "user-ha-only" } });
  });

  it("HA+Atlas user gets both clients and the same stable principal", async () => {
    const f = fixture();
    const viaHa = await f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1002", "client-ha"),
    });
    const viaAtlas = await f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1002", "client-atlas"),
    });
    const ha = await f.svc.verify(tenantId, caller, {
      clientId: "client-ha", assertion: f.tokenFor("1002", "client-ha"),
    });
    expect(viaHa).toEqual({ authorized: true, principal: { id: "user-both" } });
    expect(viaAtlas).toEqual(viaHa);
    expect(ha).toEqual(viaHa);
    expect(JSON.stringify(viaHa)).not.toContain("membership");
    expect(JSON.stringify(viaHa)).not.toContain("email");
  });

  it("revoking Atlas denies Atlas on both interfaces while HA stays intact", async () => {
    const f = fixture();
    const atlasGrant = f.grants.find((grant) => grant.userId === "user-both" &&
      grant.oauthApplicationId === "app-atlas");
    atlasGrant!.enabled = false;
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1002", "client-ha"),
    })).resolves.toEqual({ authorized: false });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1002", "client-atlas"),
    })).resolves.toEqual({ authorized: false });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-ha", assertion: f.tokenFor("1002", "client-ha"),
    })).resolves.toEqual({ authorized: true, principal: { id: "user-both" } });
  });

  it("rejects wrong caller, tenant, target client, audience, issuer and subject", async () => {
    const f = fixture();
    const assertion = f.tokenFor("1002", "client-ha");
    await expect(f.svc.verify(tenantId, undefined, { clientId: "client-atlas", assertion }))
      .rejects.toMatchObject({ status: 403 });
    await expect(f.svc.verify(tenantId, { ...caller, tenantId: foreignTenantId }, {
      clientId: "client-atlas", assertion,
    })).rejects.toMatchObject({ status: 403 });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-foreign", assertion: f.tokenFor("1002", "client-ha"),
    })).resolves.toEqual({ authorized: false });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: f.tokenFor("1002", "client-foreign"),
    })).rejects.toMatchObject({ status: 403 });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas",
      assertion: f.tokenFor("1002", "client-ha", { aud: ["client-foreign", "proj-b"] }),
    })).rejects.toMatchObject({ status: 403 });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas",
      assertion: f.tokenFor("1002", "client-ha", { iss: "https://evil.test" }),
    })).rejects.toMatchObject({ status: 401 });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas",
      assertion: f.tokenFor("not-a-subject", "client-ha"),
    })).rejects.toMatchObject({ status: 401 });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas",
      assertion: f.tokenFor("1002", "client-ha", { azp: "client-ha", client_id: "client-atlas" }),
    })).rejects.toMatchObject({ status: 401 });
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-atlas", assertion: "unknown-token",
    })).rejects.toMatchObject({ status: 401 });
  });

  it("rejects inactive user identities", async () => {
    const f = fixture();
    await expect(f.svc.verify(tenantId, caller, {
      clientId: "client-ha", assertion: f.tokenFor("1003", "client-ha"),
    })).resolves.toEqual({ authorized: false });
  });

  it("fails closed when verification dependencies are unavailable", async () => {
    const f = fixture();
    const assertion = f.tokenFor("1002", "client-ha");
    f.oidc.verifyTenantIdentityAssertion.mockRejectedValueOnce(new ServiceUnavailableException("jwks down"));
    await expect(f.svc.verify(tenantId, caller, { clientId: "client-atlas", assertion }))
      .rejects.toMatchObject({ status: 503 });
    f.oidc.verifyTenantIdentityAssertion.mockRejectedValueOnce(new Error("boom"));
    await expect(f.svc.verify(tenantId, caller, { clientId: "client-atlas", assertion }))
      .rejects.toMatchObject({ status: 401 });
    f.prisma.oAuthApplication.findUnique.mockRejectedValueOnce(new Error("db down"));
    await expect(f.svc.verify(tenantId, caller, { clientId: "client-atlas", assertion }))
      .rejects.toMatchObject({ status: 503 });
    f.rateLimit.consumeWithPolicy.mockRejectedValueOnce(new Error("limiter down"));
    await expect(f.svc.verify(tenantId, caller, { clientId: "client-atlas", assertion }))
      .rejects.toMatchObject({ status: 503 });
  });

  it("rate-limits per service identity and logs decisions without secrets", async () => {
    const f = fixture();
    const logs: string[] = [];
    vi.spyOn(Logger.prototype, "log").mockImplementation((message: unknown) => {
      logs.push(String(message));
    });
    vi.spyOn(Logger.prototype, "warn").mockImplementation((message: unknown) => {
      logs.push(String(message));
    });
    const assertion = f.tokenFor("1002", "client-ha");
    await f.svc.verify(tenantId, caller, { clientId: "client-atlas", assertion });
    expect(f.rateLimit.consumeWithPolicy).toHaveBeenCalledWith(
      `app-entitlement-verify:${tenantId}:${caller.id}`,
      { maxRequests: 120, windowSeconds: 60 },
    );
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toMatchObject({
      code: "APP_ENTITLEMENT_VERIFY", result: "allowed", tenantId,
      callerServiceIdentityId: caller.id, targetClientId: "client-atlas",
    });
    expect(logs[0]).not.toContain(assertion);
    expect(logs[0]).not.toContain("1002");
    expect(logs[0]).not.toContain("user-both");
    f.rateLimit.consumeWithPolicy.mockResolvedValueOnce({
      allowed: false, limit: 120, remaining: 0, resetAt: Date.now(), retryAfterSeconds: 30,
    });
    await expect(f.svc.verify(tenantId, caller, { clientId: "client-atlas", assertion }))
      .rejects.toMatchObject({ status: 429 });
    vi.restoreAllMocks();
  });
});
