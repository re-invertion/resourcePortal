import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TenantAuditPage } from "./tenant-activity-pages";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

describe("#515 audit log loading, empty and failed states", () => {
  it("does not claim there are no audit records on HTTP 503 and allows retry", async () => {
    let auditAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("/audit-log?")) {
        auditAttempts++;
        if (auditAttempts === 1) return json({ message: "Audit service unavailable" }, 503);
        return json({ items: [] });
      }
      return json([]);
    }));
    render(<TenantAuditPage tenantId="t1" />);
    expect(await screen.findByText("Audit log could not be loaded")).toBeTruthy();
    expect(screen.queryByText("No audit records loaded")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No audit records loaded")).toBeTruthy();
    expect(screen.queryByText("Audit log could not be loaded")).toBeNull();
    expect(auditAttempts).toBe(2);
  });

  it("does not show empty state while audit records are still loading", async () => {
    let auditAttempts = 0;
    let releasePending: (() => void) | undefined;
    const pending = new Promise<void>(resolve => { releasePending = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("/audit-log?")) { auditAttempts++; await pending; return json({ items: [] }); }
      return json([]);
    }));
    render(<TenantAuditPage tenantId="t1" />);
    await waitFor(() => expect(auditAttempts).toBe(1));
    expect(screen.queryByText("No audit records loaded")).toBeNull();
    releasePending?.();
    expect(await screen.findByText("No audit records loaded")).toBeTruthy();
  });

  it("shows empty state after a successful empty 200 response", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("/audit-log?")) return json({ items: [] });
      return json([]);
    }));
    render(<TenantAuditPage tenantId="t1" />);
    expect(await screen.findByText("No audit records loaded")).toBeTruthy();
    expect(screen.queryByText("Audit log could not be loaded")).toBeNull();
  });

  it("retains previously loaded records and warns they may be stale when a refresh fails", async () => {
    let auditAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("/audit-log?")) {
        auditAttempts++;
        if (auditAttempts === 1) return json([{ id:"a1", action:"quota.update", actorName:"Alice", resourceName:"volume-a", result:"Success", timestamp:"2026-10-10T10:00:00Z" }]);
        return json({ message: "Audit service unavailable" }, 503);
      }
      return json([]);
    }));
    render(<TenantAuditPage tenantId="t1" />);
    expect(await screen.findByText("Alice")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh audit log" }));
    expect(await screen.findByText(/Could not refresh the audit log/i)).toBeTruthy();
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.queryByText("Audit log could not be loaded")).toBeNull();
  });
});
