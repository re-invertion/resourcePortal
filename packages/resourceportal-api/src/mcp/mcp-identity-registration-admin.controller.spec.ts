import { NotFoundException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { PrismaService } from "../prisma/prisma.service";
import { McpIdentityRegistrationAdminController } from "./mcp-identity-registration-admin.controller";
import type { McpUpstreamLoginService } from "../auth/mcp-upstream-login.service";

const tenantId = "11111111-1111-4111-8111-111111111111";
const createdAt = new Date("2026-12-15T20:00:00Z");
const updatedAt = new Date("2026-12-15T20:01:00Z");

function fixture(overrides: {
  diagnostics?: Record<string, number>;
  rows?: Array<Record<string, unknown>>;
  bound?: { tenantId: string; clientId: string } | null;
  reservation?: Record<string, unknown> | null;
  reconcile?: Record<string, unknown>;
} = {}) {
  const upstream = {
    registrationDiagnostics: vi.fn().mockResolvedValue(overrides.diagnostics ?? {
      pending: 1, uncertain: 0, uncertainWithObservedClient: 0,
      uncertainWithValidatedClient: 0, uncertainWithoutClient: 0, bound: 3,
    }),
    reconcileRegistration: vi.fn().mockResolvedValue(overrides.reconcile ?? {
      state: "Bound", upstreamClientId: "340396026519785526",
    }),
  };
  const prisma = {
    mcpOAuthUpstreamRegistration: {
      findMany: vi.fn().mockResolvedValue(overrides.rows ?? []),
      findUnique: vi.fn().mockResolvedValue(overrides.reservation ?? null),
    },
    mcpOAuthUpstreamClient: {
      findUnique: vi.fn().mockResolvedValue(overrides.bound ?? null),
    },
  };
  const controller = new McpIdentityRegistrationAdminController(
    upstream as unknown as McpUpstreamLoginService,
    prisma as unknown as PrismaService,
  );
  return { controller, upstream, prisma };
}

describe("McpIdentityRegistrationAdminController (#585)", () => {
  it("exposes sanitized registration counts and states", async () => {
    const f = fixture({
      rows: [
        { tenantId, status: "Pending", observedClientId: null,
          observedClientValidated: false, createdAt, updatedAt },
        { tenantId, status: "Uncertain", observedClientId: "secret-not-numeric",
          observedClientValidated: false, createdAt, updatedAt },
        { tenantId, status: "Bound", observedClientId: "340396026519785526",
          observedClientValidated: true, createdAt, updatedAt },
      ],
    });
    const result = await f.controller.diagnostics();
    expect(result.summary).toMatchObject({ pending: 1, bound: 3 });
    expect(result.items.map(item => item.state)).toEqual(["Pending", "Uncertain", "Bound"]);
    expect(JSON.stringify(result)).not.toContain("secret-not-numeric");
    expect(result.items[2].observedClientId).toBe("340396026519785526");
  });

  it("reconciles idempotently without exposing upstream mutation", async () => {
    const f = fixture({ reconcile: { state: "Bound", upstreamClientId: "340396026519785526" } });
    await expect(f.controller.reconcile(tenantId)).resolves.toEqual({
      tenantId, state: "Bound", upstreamClientId: "340396026519785526",
    });
    expect(f.upstream.reconcileRegistration).toHaveBeenCalledWith(tenantId, undefined);
    await f.controller.reconcile(tenantId, { upstreamClientId: "340396026519785526" });
    expect(f.upstream.reconcileRegistration).toHaveBeenLastCalledWith(tenantId, "340396026519785526");
  });

  it("reports uncertain registrations without a validated id distinctly", async () => {
    const f = fixture({ reconcile: { state: "Uncertain" } });
    await expect(f.controller.reconcile(tenantId)).resolves.toEqual({ tenantId, state: "Uncertain" });
  });

  it("returns not found for a tenant without any identity registration", async () => {
    const f = fixture();
    await expect(f.controller.tenant(tenantId)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("does not expose a tenantId route param that the global tenant guard would intercept", () => {
    const method = (name: "reconcile" | "tenant") =>
      Object.getOwnPropertyDescriptor(McpIdentityRegistrationAdminController.prototype, name)
        ?.value as (...args: unknown[]) => unknown;
    expect(Reflect.getMetadata("path", method("reconcile")) as string).not.toMatch(/:tenantId\b/);
    expect(Reflect.getMetadata("path", method("tenant")) as string).not.toMatch(/:tenantId\b/);
  });

  it("returns the bound upstream client for an existing registration", async () => {
    const f = fixture({ bound: { tenantId, clientId: "340396026519785526" } });
    await expect(f.controller.tenant(tenantId)).resolves.toMatchObject({
      tenantId, state: "Bound", upstreamClientId: "340396026519785526",
    });
  });
});
