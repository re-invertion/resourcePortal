import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { UserStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { AppConsumersService } from "./app-consumers.service";

const tenantId = "11111111-1111-4111-8111-111111111111";
const membershipId = "22222222-2222-4222-8222-222222222222";
const appId = "33333333-3333-4333-8333-333333333333";
const userId = "44444444-4444-4444-8444-444444444444";
const actor = { id: "55555555-5555-4555-8555-555555555555", email: "admin@example.test", displayName: "Admin", status: UserStatus.Active };
const issuer = "https://zitadel.test";
const provider = { enabled: true, issuer, zitadelProjectId: "1234", status: "Enabled" };
const app = { id: appId, tenantId, zitadelProjectId: "1234", tenant: { status: "Active", tenantOidcProvider: provider } };
const identity = { userId, providerType: "zitadel", identityProviderId: null, user: { status: UserStatus.Active } };
const membership = {
  id: membershipId, userId, status: "Active",
  roles: [{ roleId: "sso-login" }],
  groupMemberships: [],
  appGrants: [{ id: "grant-1" }],
};

function fixture() {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    tenantMembership: { count: vi.fn().mockResolvedValue(1), findFirst: vi.fn().mockResolvedValue({
      ...membership, user: { status: UserStatus.Active },
      tenant: { name: "Acme", status: "Active" },
    }) },
    oAuthApplication: { findFirst: vi.fn().mockResolvedValue({ id: appId, name: "Home Assistant" }) },
    tenantAppClientGrant: {
      upsert: vi.fn().mockResolvedValue({ id: "grant-1", enabled: true }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    tenantNativeAppGrant: {
      upsert: vi.fn().mockResolvedValue({ id: "native-1", enabled: true }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    tenantOidcProvider: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    auditLogEntry: { create: vi.fn().mockResolvedValue({}) },
  };
  const prisma = {
    tenantMembership: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(membership),
      findFirst: vi.fn().mockResolvedValue({ id: membershipId }),
    },
    oAuthApplication: {
      findUnique: vi.fn().mockResolvedValue(app),
    },
    mcpOAuthUpstreamClient: { findUnique: vi.fn().mockResolvedValue(null) },
    serviceIdentity: { findUnique: vi.fn().mockResolvedValue(null) },
    userIdentity: { findUnique: vi.fn().mockResolvedValue(identity) },
    $transaction: vi.fn(async (callback: (tx: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  return { svc: new AppConsumersService(prisma as never), tx, prisma };
}

describe("#430 unified membership / exact OAuth client authorization", () => {
  it("returns all members from one tenant list with no secrets", async () => {
    const f = fixture();
    f.prisma.tenantMembership.findMany.mockResolvedValue([{
      id: membershipId, status: "Active", createdAt: new Date(), user: { id: userId, email: "user@example.test", status: "Active" },
      appGrants: [{ oauthApplicationId: appId, application: { id: appId, name: "Home Assistant" }, enabled: true, updatedAt: new Date() }],
      nativeAppGrants: [{ clientKey: "web", enabled: true, updatedAt: new Date() }],
    }]);
    const items = await f.svc.list(tenantId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ membershipId, nativeGrants: [{ clientKey: "web", enabled: true }],
      grants: [{ applicationId: appId, applicationName: "Home Assistant" }] });
    for (const forbidden of ["clientSecret", "refreshToken", "externalSubject", "zitadelGrantId"]) {
      expect(JSON.stringify(items)).not.toContain(forbidden);
    }
    expect(f.prisma.tenantMembership.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId } }));
  });

  it("grants a local app to an existing RP role-bearing member with audit and tenant lock", async () => {
    const f = fixture();
    await expect(f.svc.grant(tenantId, membershipId, appId, actor)).resolves.toMatchObject({
      applicationId: appId, enabled: true,
    });
    expect(f.tx.$queryRaw).toHaveBeenCalledOnce();
    expect(f.tx.tenantAppClientGrant.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { membershipId_oauthApplicationId: { membershipId, oauthApplicationId: appId } },
    }));
    expect(f.tx.auditLogEntry.create).toHaveBeenCalledOnce();
    expect(f.tx.tenantOidcProvider.updateMany).toHaveBeenCalledWith({
      where: { tenantId, status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
      data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
    });
    expect(f.tx.tenantOidcProvider.updateMany.mock.invocationCallOrder[0])
      .toBeLessThan(f.tx.auditLogEntry.create.mock.invocationCallOrder[0]);
  });

  it("never disables existing tenant SSO for an RP-only member's app or native grant", async () => {
    const f = fixture();
    f.tx.tenantMembership.count.mockResolvedValue(0);
    await expect(f.svc.grant(tenantId, membershipId, appId, actor))
      .resolves.toMatchObject({ enabled: true });
    await expect(f.svc.grantNative(tenantId, membershipId, "web", actor))
      .resolves.toEqual({ clientKey: "web", enabled: true });
    expect(f.tx.tenantMembership.count).toHaveBeenCalledTimes(2);
    expect(f.tx.tenantOidcProvider.updateMany).not.toHaveBeenCalled();
  });

  it("wakes explicit and guarded automatic provisioning after native Web/CLI grant", async () => {
    const f = fixture();
    const expediteMemberReadiness = vi.fn().mockResolvedValue({ status: "pending" });
    const reconcilePromptly = vi.fn().mockResolvedValue(undefined);
    const svc = new AppConsumersService(f.prisma as never,
      { expediteMemberReadiness } as never, { reconcilePromptly } as never);
    await expect(svc.grantNative(tenantId, membershipId, "web", actor))
      .resolves.toEqual({ clientKey: "web", enabled: true });
    expect(expediteMemberReadiness).toHaveBeenCalledWith(tenantId, userId);
    expect(reconcilePromptly).toHaveBeenCalledOnce();
    expect(f.tx.tenantOidcProvider.updateMany).toHaveBeenCalledWith({
      where: { tenantId, status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
      data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
    });
  });

  it("rejects cross-tenant app, self-service and inactive membership with no write", async () => {
    const f = fixture();
    f.tx.oAuthApplication.findFirst.mockResolvedValueOnce(null);
    await expect(f.svc.grant(tenantId, membershipId, appId, actor)).rejects.toBeInstanceOf(NotFoundException);
    await expect(f.svc.grant(tenantId, membershipId, appId, { ...actor, id: userId })).rejects.toBeInstanceOf(ForbiddenException);
    f.tx.tenantMembership.findFirst.mockResolvedValueOnce({
      ...membership, user: { status: UserStatus.Active }, tenant: { name: "Acme", status: "Active" }, status: "Suspended",
    });
    await expect(f.svc.grant(tenantId, membershipId, appId, actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.tx.tenantAppClientGrant.upsert).not.toHaveBeenCalled();
  });

  it("keeps revoke history, does not remove membership or roles", async () => {
    const f = fixture();
    await expect(f.svc.revoke(tenantId, membershipId, appId, actor)).resolves.toEqual({
      applicationId: appId, enabled: false,
    });
    expect(f.tx.tenantAppClientGrant.updateMany).toHaveBeenCalledWith({
      where: { tenantId, membershipId, oauthApplicationId: appId, enabled: true },
      data: { enabled: false, updatedBy: actor.id },
    });
    f.tx.tenantAppClientGrant.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.svc.revoke(tenantId, membershipId, appId, actor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("enforces sso-login AND matching grant: Viewer or Owner alone is insufficient", async () => {
    const f = fixture();
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "external-client")).toBe(true);
    f.prisma.tenantMembership.findUnique.mockResolvedValueOnce({
      ...membership, roles: [{ roleId: "tenant-owner" }],
    });
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "external-client")).toBe(false);
    f.prisma.tenantMembership.findUnique.mockResolvedValueOnce({
      ...membership, roles: [{ roleId: "sso-login" }], appGrants: [],
    });
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "external-client")).toBe(false);
    f.prisma.tenantMembership.findUnique.mockResolvedValueOnce({
      ...membership, roles: [], groupMemberships: [{ group: { roles: [{ roleId: "sso-login" }] } }],
    });
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "external-client")).toBe(true);
  });

  it("rejects wrong issuer, unlinked user, disabled tenant or grant and forged subject", async () => {
    const f = fixture();
    expect(await f.svc.mayIssueClientToken("http://bad", "123456", "client")).toBe(false);
    expect(await f.svc.mayIssueClientToken(issuer, "not-signed", "client")).toBe(false);
    f.prisma.userIdentity.findUnique.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "client")).toBe(false);
    f.prisma.oAuthApplication.findUnique.mockResolvedValueOnce({
      ...app, tenant: { status: "Active", tenantOidcProvider: { ...provider, enabled: false } },
    });
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "client")).toBe(false);
    f.prisma.oAuthApplication.findUnique.mockResolvedValueOnce({
      ...app, tenant: { status: "Active", tenantOidcProvider: { ...provider, zitadelProjectId: "different" } },
    });
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "client")).toBe(false);
    f.prisma.tenantMembership.findUnique.mockResolvedValueOnce({ ...membership, status: "Suspended" });
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "client")).toBe(false);
  });

  it("keeps RP Web and CLI grants independent for the same UserIdentity", async () => {
    const f = fixture();
    expect(await f.svc.mayIssueNativeRpToken(issuer, "123456", "web")).toBe(true);
    expect(await f.svc.mayIssueNativeRpToken(issuer, "123456", "cli")).toBe(true);
    expect(f.prisma.tenantMembership.findFirst.mock.calls[0]?.[0] as unknown).toMatchObject({
      where: { nativeAppGrants: { some: { clientKey: "web", enabled: true } } },
    });
    expect(f.prisma.tenantMembership.findFirst.mock.calls[1]?.[0] as unknown).toMatchObject({
      where: { nativeAppGrants: { some: { clientKey: "cli", enabled: true } } },
    });
    f.prisma.tenantMembership.findFirst.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueNativeRpToken(issuer, "123456", "web")).toBe(false);
  });

  it("allows independent native grant/revoke and rejects unknown native keys", async () => {
    const f = fixture();
    expect(await f.svc.grantNative(tenantId, membershipId, "web", actor)).toEqual({
      clientKey: "web", enabled: true,
    });
    expect(f.tx.tenantOidcProvider.updateMany).toHaveBeenCalledWith({
      where: { tenantId, status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
      data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
    });
    expect(await f.svc.revokeNative(tenantId, membershipId, "cli", actor)).toEqual({
      clientKey: "cli", enabled: false,
    });
    await expect(f.svc.grantNative(tenantId, membershipId, "unknown" as "web", actor))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it("limits MCP DCR issuance to verified users with active SSO and tenant MCP allowance", async () => {
    const f = fixture();
    const active = {
      id: membershipId,
      tenant: {
        mcpSettings: { enabled: true, accessMode: "SelectedMembers",
          allowedMembers: [{ membershipId }] },
      },
    };
    f.prisma.tenantMembership.findMany.mockResolvedValue([active]);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "123456")).toBe(true);
    const where = (f.prisma.tenantMembership.findMany.mock.calls[0]?.[0] as unknown as {
      where: { userId: string; status: string; tenant: { status: string }; OR: unknown[] };
    }).where;
    expect(where).toMatchObject({ userId, status: "Active", tenant: { status: "Active" } });
    expect(where.OR).toContainEqual({ roles: { some: { roleId: "sso-login" } } });
    f.prisma.tenantMembership.findMany.mockResolvedValueOnce([{ ...active,
      tenant: { mcpSettings: { ...active.tenant.mcpSettings, allowedMembers: [] } } }]);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "123456")).toBe(false);
    f.prisma.tenantMembership.findMany.mockResolvedValueOnce([{ ...active,
      tenant: { mcpSettings: { enabled: false, accessMode: "AllMembers", allowedMembers: [] } } }]);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "123456")).toBe(false);
    f.prisma.tenantMembership.findMany.mockResolvedValueOnce([{ ...active,
      tenant: { mcpSettings: { enabled: true, accessMode: "AllMembers", allowedMembers: [] } } }]);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "123456")).toBe(true);
    f.prisma.tenantMembership.findMany.mockResolvedValueOnce([]);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "123456")).toBe(false);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "bad-subject")).toBe(false);
    f.prisma.userIdentity.findUnique.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueMcpDcrToken(issuer, "123456")).toBe(false);
  });

  it("authorizes an identity-only MCP client for precisely its tenant, independently of Web grants", async () => {
    const f = fixture();
    f.prisma.mcpOAuthUpstreamClient.findUnique.mockResolvedValue({
      tenantId, clientId: "340396026519785524",
    });
    f.prisma.tenantMembership.findMany.mockResolvedValue([{
      id: membershipId,
      tenant: { mcpSettings: { enabled: true, accessMode: "AllMembers", allowedMembers: [] } },
    }]);
    await expect(f.svc.mayIssueMcpUpstreamToken(
      issuer, "123456", "340396026519785524",
    )).resolves.toBe(true);
    const where = (f.prisma.tenantMembership.findMany.mock.calls[0]?.[0] as unknown as {
      where: { tenantId: string };
    }).where;
    expect(where.tenantId).toBe(tenantId);
    expect(f.prisma.tenantMembership.findFirst).not.toHaveBeenCalled(); // no Web grants
    f.prisma.tenantMembership.findMany.mockResolvedValue([]);
    await expect(f.svc.mayIssueMcpUpstreamToken(
      issuer, "123456", "340396026519785524",
    )).resolves.toBe(false);
    f.prisma.mcpOAuthUpstreamClient.findUnique.mockResolvedValue(null);
    await expect(f.svc.mayIssueMcpUpstreamToken(
      issuer, "123456", "random-unregistered-client",
    )).resolves.toBe(false);
  });

  it("re-evaluates the exact MCP upstream client's tenant allowlist on each token or refresh decision", async () => {
    const f = fixture();
    const clientId = "340396026519785524";
    const tenantB = "66666666-6666-4666-8666-666666666666";
    f.prisma.mcpOAuthUpstreamClient.findUnique.mockResolvedValue({ tenantId, clientId });
    const allowed = { id: membershipId, tenant: {
      mcpSettings: { enabled: true, accessMode: "SelectedMembers", allowedMembers: [{ membershipId }] },
    } };
    f.prisma.tenantMembership.findMany
      .mockResolvedValueOnce([allowed]) // initial token
      .mockResolvedValueOnce([{ ...allowed, tenant: {
        mcpSettings: { ...allowed.tenant.mcpSettings, allowedMembers: [] },
      } }]) // current membership removed from allowlist before refresh
      .mockResolvedValueOnce([{ ...allowed, tenant: {
        mcpSettings: { enabled: false, accessMode: "AllMembers", allowedMembers: [] },
      } }]) // tenant disabled before another refresh
      .mockResolvedValueOnce([allowed]); // restored for final check
    await expect(f.svc.mayIssueMcpUpstreamToken(issuer, "123456", clientId)).resolves.toBe(true);
    await expect(f.svc.mayIssueMcpUpstreamToken(issuer, "123456", clientId)).resolves.toBe(false);
    await expect(f.svc.mayIssueMcpUpstreamToken(issuer, "123456", clientId)).resolves.toBe(false);
    await expect(f.svc.mayIssueMcpUpstreamToken(issuer, "123456", clientId)).resolves.toBe(true);
    const calls = f.prisma.tenantMembership.findMany.mock.calls;
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const query = call[0] as unknown as { where: {
        userId: string; tenantId: string; status: string;
        tenant: { status: string }; OR: unknown[];
      } };
      expect(query).toMatchObject({ where: {
        userId, tenantId, status: "Active", tenant: { status: "Active" },
      } });
      expect(query.where.OR).toContainEqual({ roles: { some: { roleId: "sso-login" } } });
      expect(query.where.tenantId).not.toBe(tenantB);
    }
    expect(f.prisma.mcpOAuthUpstreamClient.findUnique).toHaveBeenCalledTimes(4);
  });

  it("does not fall back to ZITADEL project roles for unknown, global or DCR clients", async () => {
    const f = fixture();
    f.prisma.oAuthApplication.findUnique.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueLegacyClientToken(issuer, "123456", "unknown-DCR")).toBe(false);
    f.prisma.oAuthApplication.findUnique.mockResolvedValueOnce({ id: "global", tenantId: null });
    expect(await f.svc.mayIssueLegacyClientToken(issuer, "123456", "platform-global")).toBe(false);
    expect(await f.svc.mayIssueLegacyClientToken(issuer, "123456", "tenant-client")).toBe(true);
  });

  it("does not authorize another user's app grant or another tenant with the same client label", async () => {
    const f = fixture();
    f.prisma.tenantMembership.findUnique.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "foreign-client")).toBe(false);
    f.prisma.oAuthApplication.findUnique.mockResolvedValueOnce({ ...app, tenantId: "foreign",
      tenant: { status: "Active", tenantOidcProvider: provider } });
    f.prisma.tenantMembership.findUnique.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueClientToken(issuer, "123456", "foreign-client")).toBe(false);
  });

  it("matches the UUID assigned by RP to the exact machine user", async () => {
    const f = fixture();
    const id = "316b7fa5-0535-4adb-9e93-963a91b1010c";
    const active = { status: "Active", zitadelUserId: id, tenantId, tenant: { status: "Active" } };
    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce(active);
    expect(await f.svc.mayIssueServiceIdentityToken(issuer, id, `rp-si-${id}`)).toBe(true);
    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce({ ...active, zitadelUserId: "900001" });
    expect(await f.svc.mayIssueServiceIdentityToken(issuer, id, `rp-si-${id}`)).toBe(false);
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "316b7fa5-0535-1adb-9e93-963a91b1010c", `rp-si-${id}`,
    )).toBe(false);
  });

  it("authorizes only an active exact-bound ServiceIdentity machine client", async () => {
    const f = fixture();
    const active = {
      status: "Active", zitadelUserId: "900001", tenantId,
      tenant: { status: "Active" },
    };
    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce(active);
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "900001", "atlas-entitlement-verifier",
    )).toBe(true);
    expect(f.prisma.serviceIdentity.findUnique).toHaveBeenCalledWith({
      where: { clientId: "atlas-entitlement-verifier" },
      select: {
        status: true, zitadelUserId: true, tenantId: true,
        tenant: { select: { status: true } },
      },
    });

    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce({ ...active, status: "Suspended" });
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "900001", "atlas-entitlement-verifier",
    )).toBe(false);
    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce({ ...active, zitadelUserId: "900002" });
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "900001", "atlas-entitlement-verifier",
    )).toBe(false);
    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce({
      ...active, tenant: { status: "Suspended" },
    });
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "900001", "atlas-entitlement-verifier",
    )).toBe(false);
    f.prisma.serviceIdentity.findUnique.mockResolvedValueOnce(null);
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "900001", "unknown-service-client",
    )).toBe(false);
    expect(await f.svc.mayIssueServiceIdentityToken(
      "http://bad", "900001", "atlas-entitlement-verifier",
    )).toBe(false);
    expect(await f.svc.mayIssueServiceIdentityToken(
      issuer, "not-numeric", "atlas-entitlement-verifier",
    )).toBe(false);
  });
});
