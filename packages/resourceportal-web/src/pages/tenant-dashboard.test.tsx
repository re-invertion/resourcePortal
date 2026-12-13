import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TenantDashboard } from "./tenant-dashboard";
import { TenantStoragePage } from "./tenant-resources";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

const baseData: Record<string, unknown> = {
  "/api/tenants/t1": { id: "t1", name: "demo", displayName: "Demo", status: "Active" },
  "/api/tenants/t1/app-groups": [
    { id: "ag1", name: "web-prod", runtimeState: "Running", effectiveRuntimeState: "Running", status: "Ready", health: "Healthy", runtimeBlockers: [], singleApps: [{ id: "a1" }, { id: "a2" }] },
    { id: "ag2", name: "worker", runtimeState: "Running", effectiveRuntimeState: "Stopped", status: "Ready", health: "Healthy", runtimeBlockers: ["BillingSuspended"], singleApps: [{ id: "a3" }] },
  ],
  "/api/tenants/t1/billing": { balanceCredits: "0", balancePln: "0", billingState: "BillingSuspended", lowBalance: false },
  "/api/tenants/t1/volumes": [{ id: "v1", name: "data", sizeBytes: "10000000000", usedSizeBytes: "3000000000" }],
  "/api/tenants/t1/quota": { storageBytes: "21474836480" },
  "/api/tenants/t1/operations": [{ id: "op1", type: "APP_GROUP_DEPLOY", status: "Succeeded", createdAt: "2026-09-10T14:00:00.000Z" }],
};

function mockDashboard(overrides: Record<string, Response | unknown> = {}) {
  const data = { ...baseData, ...overrides };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    const value = data[path];
    if (value instanceof Response) return value;
    if (value === undefined) return json({ error: { message: `Unexpected ${path}` } }, 404);
    return json(value);
  }));
}

describe("§14 common storage accounting", () => {
  it("reports an unmeasured volume instead of silently treating null usedSizeBytes as zero", async () => {
    mockDashboard({
      "/api/tenants/t1/registries": [],
      "/api/tenants/t1/volumes": [{ id: "v1", name: "data", sizeBytes: "1073741824", usedSizeBytes: null }],
    });
    render(<TenantStoragePage tenantId="t1" />);
    expect(await screen.findByText("Not fully reported (1 unmeasured volume)")).toBeTruthy();
  });

  it("shows used, allocated and tenant quota as separate binary GiB values", async () => {
    mockDashboard({ "/api/tenants/t1/registries": [] });
    render(<TenantStoragePage tenantId="t1" />);
    expect(await screen.findByRole("heading", { name: "Persistent storage accounting" })).toBeTruthy();
    expect(screen.getByText(/Binary GiB/)).toBeTruthy();
    expect(screen.getAllByText("2.8 GiB").length).toBeGreaterThan(0);
    expect(screen.getAllByText("9.3 GiB").length).toBeGreaterThan(0);
    expect(screen.getByText("20 GiB")).toBeTruthy();
  });
});

describe("TenantDashboard", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("does not claim zero used storage when the backend has not measured volume consumption", async () => {
    mockDashboard({
      "/api/tenants/t1/volumes": [{ id: "v1", sizeBytes: "1073741824", usedSizeBytes: null }],
    });
    render(<TenantDashboard tenantId="t1" />);
    await waitFor(() => expect(screen.getByTestId("metric-storage").textContent).toContain("Usage not fully reported"));
    expect(screen.getByTestId("metric-storage").textContent).not.toContain("0 B /");
  });

  it("does not claim there are no issues when billing or App Groups cannot be verified", async () => {
    mockDashboard({ "/api/tenants/t1/billing": json({ message: "unavailable" }, 503) });
    render(<TenantDashboard tenantId="t1" />);

    expect(await screen.findByText("Tenant state could not be verified")).toBeTruthy();
    expect(screen.queryByText("No urgent issues")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("offers a retry when recent App Groups fail to load", async () => {
    mockDashboard({ "/api/tenants/t1/app-groups": json({ message: "unavailable" }, 503) });
    render(<TenantDashboard tenantId="t1" />);

    expect(await screen.findByText("Applications are unavailable.")).toBeTruthy();
    const retries = screen.getAllByRole("button", { name: "Retry" });
    fireEvent.click(retries[retries.length - 1]);
    await waitFor(() => expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) => String(url).endsWith("/app-groups")).length).toBeGreaterThan(1));
  });

  it("summarizes the tenant around runtime, balance, storage and applications", async () => {
    mockDashboard();
    render(<TenantDashboard tenantId="t1" />);

    expect(await screen.findByRole("heading", { name: "Tenant Overview" })).toBeTruthy();
    const applications = screen.getByTestId("metric-applications");
    // The heading mounts before independent panel fetches settle. Await the
    // actual data rather than treating a legitimate skeleton as a failure.
    expect(await within(applications).findByText("3")).toBeTruthy();
    expect(within(applications).getByText(/across 2 App Groups/i)).toBeTruthy();
    const runtime = screen.getByTestId("metric-runtime");
    expect(await within(runtime).findByText("1")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("metric-balance").textContent).toContain("0 credits"));
    await waitFor(() => expect(screen.getByTestId("metric-storage").textContent).toContain("2.8 GiB / 9.3 GiB"));
    expect(screen.getByTestId("metric-storage").textContent).toContain("quota: 20 GiB");
  });

  it("matches the Penpot overview hierarchy without changing tenant API semantics", async () => {
    mockDashboard();
    render(<TenantDashboard tenantId="t1" />);

    expect(await screen.findByRole("heading", { name: "Tenant Overview" })).toBeTruthy();
    expect(screen.getByText(/what's happening across Demo/i)).toBeTruthy();

    const quickActions = screen.getByRole("region", { name: "Quick actions" });
    expect(within(quickActions).getByRole("link", { name: /create app group/i }).getAttribute("href")).toBe("/tenants/t1/applications/new");
    expect(within(quickActions).getByRole("link", { name: /^volumes$/i }).getAttribute("href")).toBe("/tenants/t1/volumes");
    expect(within(quickActions).getByRole("link", { name: /^domains$/i }).getAttribute("href")).toBe("/tenants/t1/domains");

    const applications = screen.getByTestId("metric-applications");
    expect(await within(applications).findByText("3")).toBeTruthy();
    expect(within(applications).getByText(/across 2 App Groups/i)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Recent App Groups" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Recent activity" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Tenant resource status" })).toBeTruthy();
  });

  it("turns BillingSuspended into an actionable human message", async () => {
    mockDashboard();
    render(<TenantDashboard tenantId="t1" />);

    const attention = await screen.findByRole("region", { name: "Needs attention" });
    expect(within(attention).getByText(/balance is empty/i)).toBeTruthy();
    expect(within(attention).getByRole("link", { name: /go to billing/i }).getAttribute("href")).toBe("/tenants/t1/billing");
    expect(within(attention).getByRole("link", { name: /open worker/i }).getAttribute("href")).toBe("/tenants/t1/app-groups/ag2");
  });

  it("does not treat an intentionally stopped App Group as an urgent issue", async () => {
    mockDashboard({
      "/api/tenants/t1/app-groups": [{ id: "ag1", name: "paused-by-user", runtimeState: "Stopped", effectiveRuntimeState: "Stopped", status: "Ready", health: "Healthy", runtimeBlockers: ["AppGroupStopped"], singleApps: [{ id: "a1" }] }],
      "/api/tenants/t1/billing": { balanceCredits: "100", balancePln: "1", billingState: "Active", lowBalance: false },
    });
    render(<TenantDashboard tenantId="t1" />);

    const attention = await screen.findByRole("region", { name: "Needs attention" });
    expect(within(attention).getByText(/no urgent issues/i)).toBeTruthy();
    expect(within(attention).queryByText(/paused-by-user needs attention/i)).toBeNull();
  });

  it("keeps healthy panels usable when one dashboard request fails", async () => {
    mockDashboard({ "/api/tenants/t1/volumes": json({ error: { message: "Storage unavailable" } }, 503) });
    render(<TenantDashboard tenantId="t1" />);

    expect(await screen.findByText("web-prod")).toBeTruthy();
    const storage = screen.getByTestId("metric-storage");
    expect(within(storage).getByText("Unavailable")).toBeTruthy();
    expect(screen.getByTestId("metric-applications").textContent).toContain("2");
  });
});
