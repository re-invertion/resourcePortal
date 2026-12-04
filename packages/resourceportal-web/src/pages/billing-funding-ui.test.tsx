import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TenantBilling } from "./tenant-resources";
import { PlatformBillingPage } from "./platform-final-pages";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("billing funding UI", () => {
  it("offers tenants voucher redemption instead of arbitrary top-up", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/tenants/t1/billing" && method === "GET") {
        return json({ balanceCredits: "25", balancePln: "0.25", billingState: "Active" });
      }
      if (url === "/api/tenants/t1/quota") {
        return json({ cpu: 2, memoryBytes: 1024, gpu: 0, storageBytes: 2048, maxSingleApps: 5, maxVolumes: 5 });
      }
      if (url === "/api/tenants/t1/billing/transactions") return json([]);
      if (url.startsWith("/api/tenants/t1/billing/usage-series?")) return json([]);
      if (url === "/api/tenants/t1/billing/vouchers/redeem" && method === "POST") {
        return json({ billing: { balanceCredits: "125" } });
      }
      return json({ error: { message: `Unexpected ${method} ${url}` } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<TenantBilling tenantId="t1" />);

    expect(await screen.findByRole("heading", { name: "Billing", level: 1 })).toBeTruthy();
    expect(screen.queryByText("Top up balance")).toBeNull();
    expect(screen.queryByRole("button", { name: "Top up" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Redeem voucher" })).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("RPV-…"), {
      target: { value: "rpv-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Redeem voucher" }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([input, init]) =>
          String(input) === "/api/tenants/t1/billing/vouchers/redeem" &&
          init?.method === "POST",
      );
      expect(call).toBeTruthy();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        code: "RPV-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      });
    });

    expect(
      fetchMock.mock.calls.some(([input]) => String(input).includes("/billing/top-up")),
    ).toBe(false);
  });

  it("shows Unlimited CPU without a misleading finite limit", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/tenants/t1/billing") return json({ balanceCredits: "25", balancePln: "0.25", billingState: "Active" });
      if (url === "/api/tenants/t1/quota") return json({
        cpu: "56", cpuUnlimited: true, memoryBytes: 1073741824, gpu: 0,
        storageBytes: 10737418240, maxSingleApps: 5, maxVolumes: 5,
      });
      return json([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<TenantBilling tenantId="t1" />);

    expect(await screen.findByText("No tenant CPU cap; per-workload CPU limits still apply")).toBeTruthy();
    expect(screen.getAllByText("Unlimited").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("56 cores")).toBeNull();
    expect(screen.getByText(/Unlimited CPU disables only the aggregate tenant CPU allocation limit/)).toBeTruthy();
  });

  it("renders usage amounts, range controls, and no tenant Transactions table", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/tenants/t1/billing") return json({ balanceCredits: "25", balancePln: "0.25", billingState: "Active" });
      if (url === "/api/tenants/t1/quota") return json({ cpu: 2, memoryBytes: 1024, gpu: 0, storageBytes: 2048, maxSingleApps: 5, maxVolumes: 5 });
      if (url.startsWith("/api/tenants/t1/billing/usage-series?")) return json({ items: [{
        id: "usage-1",
        resourceType: "SingleApp",
        periodStart: "2026-09-19T11:16:00.000Z",
        chargedCredits: "0",
        chargedPln: "0",
        theoreticalCostCredits: "0",
        usage: {
          billedReplicas: 0,
          desiredReplicas: 1,
          cpuPerReplica: "0.5",
          memoryBytesPerReplica: "536870912",
        },
      }] });
      return json([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<TenantBilling tenantId="t1" />);

    expect(await screen.findByRole("heading", { name: "Usage" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Transactions" })).toBeNull();
    expect(screen.getAllByText("0 credits").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/0 PLN/)).toBeTruthy();
    expect(screen.getAllByText("Theoretical").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Latest 0 \/ 1 · average per sample 0 \/ 1 replicas/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "7d" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Credits" }).getAttribute("aria-pressed")).toBe("true");
    const firstUsageUrl = String(fetchMock.mock.calls.find(([input]) => String(input).startsWith("/api/tenants/t1/billing/usage-series?"))?.[0]);
    const firstUsageParams = new URL(firstUsageUrl, "http://resourceportal.test").searchParams;
    expect(firstUsageParams.get("bucket")).toBe("2h");
    expect(firstUsageParams.get("from")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "30d" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "30d" }).getAttribute("aria-pressed")).toBe("true");
      expect(fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/api/tenants/t1/billing/usage-series?")).length).toBeGreaterThanOrEqual(2);
    });

    // §14 deliberately adds a tenant-scoped transaction/usage drill-down, not a platform ledger.
    expect(screen.getByRole("button", { name: "Transactions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Usage records" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "ResourceBot usage" })).toBeTruthy();
  });

  it("does not expose tenant-scoped billing details or adjustment controls to Platform Admin", async () => {
    const tenantId = "44444444-4444-4444-8444-444444444444";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/platform/tenants") return json([{ id: tenantId, name: "Commerce", displayName: "Commerce" }]);
      if (url === "/api/platform/billing/price-lists") return json([]);
      if (url === "/api/platform/billing/vouchers") return json([]);
      if (url === "/api/platform/resource-bot/prices") return json({ items: [] });
      if (url === "/api/platform/resource-bot") return json({ provider: "OpenAI", generationModel: "gpt-5.6-luna" });
      if (url.startsWith("/api/platform/billing/usage-series?")) return json({ items: [] });
      return json({ error: { message: `Unexpected ${url}` } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PlatformBillingPage />);
    fireEvent.change(await screen.findByLabelText("Tenant"), { target: { value: tenantId } });

    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/api/platform/billing/usage-series?"))).toBe(true));
    expect(screen.queryByText("Account")).toBeNull();
    expect(screen.queryByText("Quota")).toBeNull();
    expect(screen.queryByRole("button", { name: "Adjust credits" })).toBeNull();
    expect(screen.queryByRole("link", { name: /open .* billing/i })).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith(`/api/tenants/${tenantId}/`))).toBe(false);
  });
});
it("uses the platform usage-series contract and identical chart controls in Platform Billing", async () => {
  const tenantId = "44444444-4444-4444-8444-444444444444";
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/platform/tenants") return json([{ id: tenantId, name: "Commerce" }]);
    if (url === "/api/platform/billing/price-lists") return json([]);
    if (url === "/api/platform/billing/vouchers") return json([]);
    if (url === "/api/platform/resource-bot/prices") return json({ items: [] });
    if (url === "/api/platform/resource-bot") return json({ provider: "OpenAI", generationModel: "gpt-5.6-luna" });
    if (url.startsWith("/api/platform/billing/usage-series?")) {
      return json({ items: [{
        id: "usage-1",
        periodStart: "2026-09-28T12:00:00.000Z",
        chargedCredits: "1.25",
        chargedPln: "0.0125",
        theoreticalCostCredits: "1.5",
        usage: { billedReplicas: 1, desiredReplicas: 2 },
      }] });
    }
    return json({ error: { message: `Unexpected ${url}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<PlatformBillingPage />);
  fireEvent.change(await screen.findByLabelText("Tenant"), { target: { value: tenantId } });

  expect(await screen.findByRole("heading", { name: "Usage by tenant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "7d" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "Credits" }).getAttribute("aria-pressed")).toBe("true");

  const usageUrl = String(fetchMock.mock.calls.find(([input]) =>
    String(input).startsWith("/api/platform/billing/usage-series?"),
  )?.[0]);
  const params = new URL(usageUrl, "http://resourceportal.test").searchParams;
  expect(params.get("tenantId")).toBe(tenantId);
  expect(params.get("bucket")).toBe("2h");
  expect(params.get("from")).toBeTruthy();
});

it("centralizes, prefills and saves resource and AI tariff administration together", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/platform/tenants") return json([]);
    if (url === "/api/platform/billing/vouchers") return json([]);
    if (url === "/api/platform/billing/price-lists" && method === "GET") return json([{
      id: "price-1",
      version: 3,
      effectiveFrom: "2026-09-28T12:00:00.000Z",
      cpuCreditsPerVcpuHour: "1",
      memoryCreditsPerGbHour: "2",
      storageCreditsPerGbHour: "3",
      gpuCreditsPerGpuHour: "4",
    }]);
    if (url === "/api/platform/resource-bot/prices" && method === "GET") return json({ items: [{
      id: "ai-1",
      provider: "OpenAI",
      model: "gpt-5.6-luna",
      effectiveFrom: "2026-09-28T12:00:00.000Z",
      inputCreditsPer1M: "5",
      cachedInputCreditsPer1M: "6",
      outputCreditsPer1M: "7",
      embeddingCreditsPer1M: "8",
    }] });
    if ((url === "/api/platform/billing/price-lists" || url === "/api/platform/resource-bot/prices") && method === "POST") return json({ id: "new" });
    if (url === "/api/platform/resource-bot") return json({ provider: "OpenAI", generationModel: "gpt-5.6-luna" });
    return json({ error: { message: `Unexpected ${method} ${url}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<PlatformBillingPage activeSection="pricing" />);

  expect(await screen.findByRole("heading", { name: "Platform pricing" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Compute & storage" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "AI & ResourceBot" })).toBeTruthy();
  await waitFor(() => expect((screen.getByLabelText("CPU credits / vCPU h") as HTMLInputElement).value).toBe("1"));
  expect((screen.getByLabelText("Storage credits / GB h") as HTMLInputElement).value).toBe("3");
  expect((screen.getByLabelText("Input credits / 1M") as HTMLInputElement).value).toBe("5");
  expect((screen.getByLabelText("Embedding credits / 1M") as HTMLInputElement).value).toBe("8");

  fireEvent.change(screen.getByLabelText("CPU credits / vCPU h"), { target: { value: "1.5" } });
  fireEvent.change(screen.getByLabelText("Input credits / 1M"), { target: { value: "5.5" } });
  fireEvent.click(screen.getByRole("button", { name: "Create resource + AI pricing version" }));

  await waitFor(() => {
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(2);
    const resource = posts.find(([input]) => String(input) === "/api/platform/billing/price-lists");
    const ai = posts.find(([input]) => String(input) === "/api/platform/resource-bot/prices");
    expect(resource).toBeTruthy();
    expect(ai).toBeTruthy();
    const resourceBody = JSON.parse(String(resource?.[1]?.body));
    const aiBody = JSON.parse(String(ai?.[1]?.body));
    expect(resourceBody.cpuCreditsPerVcpuHour).toBe("1.5");
    expect(aiBody.inputCreditsPer1M).toBe("5.5");
    expect(resourceBody.effectiveFrom).toBe(aiBody.effectiveFrom);
  });
});

it("shows persistent voucher codes and captures an optional expiration date when Platform Admin creates one", async () => {
  const created = {
    id: "voucher-2",
    code: "RPV-NEWVISIBLECODE1234567890",
    valueCredits: "250",
    status: "Active",
    expiresAt: "2026-10-01T10:30:00.000Z",
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/platform/tenants") return json([]);
    if (url === "/api/platform/billing/price-lists") return json([]);
    if (url === "/api/platform/billing/vouchers" && method === "GET") {
      return json([{
        id: "voucher-1",
        code: "RPV-PERSISTEDCODE1234567890",
        valueCredits: "100",
        status: "Active",
        expiresAt: null,
      }]);
    }
    if (url === "/api/platform/billing/vouchers" && method === "POST") return json(created);
    return json({ error: { message: `Unexpected ${method} ${url}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<PlatformBillingPage activeSection="vouchers" />);

  expect(await screen.findByText("RPV-PERSISTEDCODE1234567890")).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "Code" })).toBeTruthy();
  expect(screen.getByText("Never")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Create voucher" }));
  expect(screen.getByLabelText("Expiration date")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Credit value"), { target: { value: "250" } });
  fireEvent.change(screen.getByLabelText("Expiration date"), { target: { value: "2026-10-01T12:30" } });
  const voucherDialog = screen.getByRole("dialog", { name: "Create voucher" });
  fireEvent.click(within(voucherDialog).getByRole("button", { name: "Create voucher" }));

  await waitFor(() => {
    const call = fetchMock.mock.calls.find(([input, init]) =>
      String(input) === "/api/platform/billing/vouchers" && init?.method === "POST",
    );
    expect(call).toBeTruthy();
    const body = JSON.parse(String(call?.[1]?.body));
    expect(body.valueCredits).toBe("250");
    expect(body.expiresAt).toBe(new Date("2026-10-01T12:30").toISOString());
  });
  expect(await screen.findByRole("heading", { name: "Voucher created" })).toBeTruthy();
  expect(screen.getByText("RPV-NEWVISIBLECODE1234567890")).toBeTruthy();
});
it("shows tenant quota read-only and never calls the removed quota PATCH endpoint (#269)", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/quota")) return json({
      cpu: 3, memoryBytes: 1024, gpu: 0, storageBytes: 4096, maxSingleApps: 4, maxVolumes: 5,
    });
    if (url.endsWith("/billing")) return json({ balanceCredits: "1", billingState: "Active" });
    if (url.includes("/usage-series")) return json({ items: [] });
    if (init?.method === "PATCH") return json({ error: "Forbidden" }, 404);
    return json([]);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<TenantBilling tenantId="t1" />);
  expect(await screen.findByText("Allocated by Platform Admin.", { exact: false })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save quota" })).toBeNull();
  expect(screen.queryByRole("spinbutton")).toBeNull();
  expect(fetchMock.mock.calls.some(([input, init]) =>
    String(input).endsWith("/quota") && init?.method === "PATCH",
  )).toBe(false);
});
