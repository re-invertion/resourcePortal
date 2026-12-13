import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformPage } from "./platform";
import { PlatformInfrastructurePage } from "./platform-final-pages";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function installApi(releaseOverride?: unknown, tenantList: unknown[] = [], tenantQuota?: unknown) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/health") return json({ status: "ok", service: "resource-portal-api", dependencies: { postgres: "ok" } });
    if (url === "/api/tenants") return json([]);
    if (url === "/api/platform/tenants") return json(tenantList);
    if (url.endsWith("/quota") && tenantQuota !== undefined) return json(tenantQuota);
    if (url === "/api/platform/users") return json([]);
    if (url === "/api/platform/swarm-cluster") return json({ health: "Healthy", nodeCount: 3, managerCount: 1, lastSyncedAt: "2026-09-13T18:00:00.000Z" });
    if (url === "/api/platform/remote-locations") return json([]);
    if (url === "/api/platform/storage-backends") return json([]);
    if (url === "/api/platform/resource-usage") return json({ cpuUsedNano: "0", cpuTotalNano: "0", memoryUsedBytes: "0", memoryTotalBytes: "0", gpuUsed: 0, gpuTotal: 0, storageUsedBytes: "0", storageTotalBytes: "0", runningReplicas: 0 });
    if (url === "/api/platform/release") return json(releaseOverride ?? { currentVersion: "0.2.66", latestVersion: "0.2.67", updateAvailable: true, updateEligible: true, supportedFromVersions: ["0.2.66"], sourceSupported: true, releaseFeedAvailable: true, rollbackPolicy: "image-only", automaticRollbackAvailable: true, fallbackCommand: "sudo ./resourceportal-install.sh --mode upgrade --manifest /absolute/path/resourceportal-release-manifest.json --non-interactive" });
    if (url === "/api/platform/identity-providers") return json([]);
    if (url === "/api/platform/oauth-applications") return json([]);
    if (url === "/api/platform/service-identities") return json([]);
    if (url === "/api/platform/billing/price-lists") return json([]);
    if (url === "/api/platform/billing/vouchers") return json([]);
    if (url === "/api/platform/maintenance") return json({ enabled: false, reason: null });
    if (url === "/api/platform/email") return json({ enabled: false, configured: false, host: null, port: 587, mode: "STARTTLS", username: null, passwordConfigured: false, fromEmail: null, fromName: "ResourcePortal", replyTo: null, lastValidatedAt: null, lastTestSentAt: null, lastError: null });
    if (url === "/api/platform/dns") return json({ provider: "Cloudflare", enabled: false, available: false, configured: false, tokenConfigured: false, zoneId: null, zoneName: null, baseDomain: "resource-portal.pl", targetHostname: "resource-portal.pl", lastValidatedAt: null, lastError: null });
    if (url === "/api/platform/resource-bot") return json({ provider: "OpenAI", enabled: true, available: false, configured: false, apiKeyConfigured: false, generationModel: "gpt-5.6-luna", embeddingModel: "text-embedding-3-small", lastValidatedAt: null, lastError: null });
    if (url === "/api/platform/resource-bot/prices") return json({ items: [] });
    if (url === "/api/platform/network-egress") return json({ enabled: true, revision: 1, protectedCidrs: ["10.0.0.0/8"], updatedAt: null, enforcement: null, appGroups: [], rules: [] });
    return json({ error: { message: `Unexpected ${url}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Platform Admin final routes", () => {
  it.each([
    ["overview", "Platform overview"],
    ["tenants", "Tenants"],
    ["users", "Users"],
    ["infrastructure", "Infrastructure"],
    ["identity", "Identity & access"],
    ["billing", "Billing"],
    ["resource-bot", "AI & ResourceBot"],
    ["dns", "DNS & Domains"],
    ["network-egress", "Network Egress"],
    ["security", "Security & operations"],
    ["maintenance", "Maintenance"],
    ["mcp", "Platform Admin MCP"],
    ["settings", "Settings"],
  ])("renders %s with the final page header", async (section, heading) => {
    installApi();
    render(<PlatformPage section={section} />);
    expect(await screen.findByRole("heading", { name: heading, level: 1 })).toBeTruthy();
  });

  it.each([["identity-providers", "Identity providers"], ["credentials", "Credentials"]])("renders distinct %s final screens", async (section, heading) => {
    installApi();
    render(<PlatformPage section={section} />);
    expect(await screen.findByRole("heading", { name: heading, level: 1 })).toBeTruthy();
  });

  it("routes Billing subpages through the standard tabs", async () => {
    installApi();
    const { rerender } = render(<PlatformPage section="billing" segments={["pricing"]} />);
    expect(await screen.findByRole("heading", { name: "Platform pricing" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Pricing" }).getAttribute("aria-current")).toBe("page");

    rerender(<PlatformPage section="billing" segments={["vouchers"]} />);
    expect(await screen.findByRole("heading", { name: "Vouchers" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Vouchers" }).getAttribute("aria-current")).toBe("page");
  });

  it("keeps legacy identity and storage deep links on the final UI", async () => {
    installApi();
    const { rerender } = render(<PlatformPage section="identity-providers" />);
    expect(await screen.findByRole("heading", { name: "Identity providers", level: 1 })).toBeTruthy();
    rerender(<PlatformPage section="storage-backends" />);
    expect(await screen.findByRole("heading", { name: "Infrastructure", level: 1 })).toBeTruthy();
  });

  it("lets a platform administrator disable tenant CPU quota enforcement without changing the finite limit", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const fetchMock = installApi(undefined, [{
      id: tenantId, name: "p4tkry", displayName: "P4TKRY", status: "Active",
    }], {
      id: "quota-1", tenantId, cpu: "56", cpuUnlimited: false, cpuAllocated: 55.99,
      memoryBytes: "68719476736", gpu: 0, storageBytes: "1099511627776",
      maxSingleApps: 100, maxVolumes: 100,
    });
    render(<PlatformPage section="tenants" />);
    await screen.findByRole("option", { name: /P4TKRY \(11111111\)/ });
    fireEvent.change(screen.getByLabelText("Quota tenant"), { target: { value: tenantId } });
    expect(await screen.findByText(/Currently allocated: 55\.99 CPU cores/)).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: /Unlimited CPU/ }));
    await waitFor(() => expect((screen.getByLabelText("CPU limit (cores)") as HTMLInputElement).disabled).toBe(true));
    expect(screen.getByText(/Physical capacity, scheduler admission and per-application CPU limits still apply/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save quota" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([input, init]) =>
        String(input).endsWith(`/tenants/${tenantId}/quota`) && init?.method === "PATCH");
      expect(call).toBeTruthy();
      expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ cpu: 56, cpuUnlimited: true });
    });
  });

  it("does not expose raw JSON editors as the primary Platform Admin UI", async () => {
    installApi();
    render(<PlatformPage section="maintenance" />);
    await screen.findByRole("heading", { name: "Maintenance", level: 1 });
    expect(screen.queryByRole("textbox", { name: /json/i })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /raw json|json payload|json configuration/i })).toBeNull();
  });
});

it("matches the Penpot Platform overview hierarchy with truthful platform data", async () => {
  installApi();
  render(<PlatformPage section="overview" />);
  expect(await screen.findByRole("heading", { name: "Platform overview", level: 1 })).toBeTruthy();
  for (const label of ["Tenants", "Swarm nodes", "Storage backends", "Identity providers"]) expect(screen.getAllByText(label).length).toBeGreaterThan(0);
  expect(screen.getByRole("heading", { name: "Platform health" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Administration" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Needs attention" })).toBeNull();
});

it("keeps Platform Admin tenant inventory read-only and isolated from tenant workspaces", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/platform/tenants") {
      return json([{
        id: "11111111-1111-4111-8111-111111111111",
        name: "commerce",
        displayName: "Commerce",
        status: "Active",
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-29T00:00:00.000Z",
      }]);
    }
    return json([]);
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<PlatformPage section="tenants" />);

  expect(await screen.findByText("Commerce")).toBeTruthy();
  expect(screen.getByText("Tenant isolation is enforced")).toBeTruthy();
  expect(screen.queryByRole("link", { name: /open|billing|activity/i })).toBeNull();
  expect(
    [...document.querySelectorAll("a")].some((anchor) =>
      anchor.getAttribute("href")?.startsWith("/tenants/"),
    ),
  ).toBe(false);
});

it("shows the global ResourcePortal user directory in Platform Admin", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/platform/users") {
      return json([{
        id: "22222222-2222-4222-8222-222222222222",
        email: "owner@example.test",
        displayName: "Owner User",
        status: "Active",
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-29T00:00:00.000Z",
      }]);
    }
    return json([]);
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<PlatformPage section="users" />);

  expect(await screen.findByRole("heading", { name: "Users", level: 1 })).toBeTruthy();
  expect(screen.getByText("Owner User")).toBeTruthy();
  expect(screen.getByText("owner@example.test")).toBeTruthy();
});


it("filters and searches Platform Admin tenant inventory", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/platform/tenants") return json([
      { id: "t1", name: "commerce", displayName: "Commerce", status: "Active", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-29T00:00:00.000Z" },
      { id: "t2", name: "sandbox", displayName: "Sandbox", status: "Suspended", createdAt: "2026-09-02T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z" },
    ]);
    return json([]);
  }));
  render(<PlatformPage section="tenants" />);
  expect(await screen.findByText("Commerce")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search tenants"), { target: { value: "sandbox" } });
  expect(screen.queryByText("Commerce")).toBeNull();
  expect(screen.getByText("Sandbox")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search tenants"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Filter tenants by status"), { target: { value: "Suspended" } });
  expect(screen.queryByText("Commerce")).toBeNull();
  expect(screen.getByText("Sandbox")).toBeTruthy();
});

it("filters and searches the Platform Admin user directory", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/platform/users") return json([
      { id: "u1", email: "owner@example.test", displayName: "Owner User", status: "Active", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-29T00:00:00.000Z" },
      { id: "u2", email: "blocked@example.test", displayName: "Blocked User", status: "Suspended", createdAt: "2026-09-02T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z" },
    ]);
    return json([]);
  }));
  render(<PlatformPage section="users" />);
  expect(await screen.findByText("Owner User")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search users"), { target: { value: "blocked@example.test" } });
  expect(screen.queryByText("Owner User")).toBeNull();
  expect(screen.getByText("Blocked User")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search users"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Filter users by status"), { target: { value: "Active" } });
  expect(screen.getByText("Owner User")).toBeTruthy();
  expect(screen.queryByText("Blocked User")).toBeNull();
});

it("lets the operator pick an eligible intermediate target when the latest release is incompatible", async () => {
  const fetchMock = installApi({
    currentVersion: "0.2.66", latestVersion: "0.2.69", updateAvailable: true, updateEligible: false,
    supportedFromVersions: ["0.2.68"], sourceSupported: false, sourceSupportReason: "unsupported-source-version",
    releaseFeedAvailable: true, rollbackPolicy: "image-only", automaticRollbackAvailable: true,
    availableTargets: [
      { version: "0.2.69", updateEligible: false, sourceSupportReason: "unsupported-source-version" },
      { version: "0.2.68", updateEligible: true, sourceSupportReason: "supported" },
      { version: "0.2.67", updateEligible: false, sourceSupportReason: "unsupported-source-version" },
    ],
  });
  render(<PlatformPage section="infrastructure" segments={["updates"]} />);

  const update = await screen.findByRole("button", { name: "Update ResourcePortal" });
  expect((update as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(update);

  expect(await screen.findByText("Automatic rollback is not guaranteed")).toBeTruthy();
  const target = screen.getByLabelText("Target update version") as HTMLSelectElement;
  expect(target.value).toBe("0.2.68");
  fireEvent.change(screen.getByLabelText("Update confirmation"), { target: { value: "AKTUALIZUJ" } });
  fireEvent.click(screen.getByRole("button", { name: "Start update" }));

  await vi.waitFor(() => {
    const call = fetchMock.mock.calls.find(([url, init]) =>
      String(url) === "/api/platform/release/update" && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(call).toBeTruthy();
    expect(JSON.parse(String((call?.[1] as RequestInit | undefined)?.body))).toEqual({
      targetVersion: "0.2.68",
      confirmation: "AKTUALIZUJ",
    });
  });
});

it("requires an explicit typed confirmation before starting a ResourcePortal update", async () => {
  const fetchMock = installApi();
  render(<PlatformPage section="infrastructure" segments={["updates"]} />);

  const update = await screen.findByRole("button", { name: "Update ResourcePortal" });
  fireEvent.click(update);
  expect(screen.getByRole("dialog", { name: "Confirm ResourcePortal update" })).toBeTruthy();

  const start = screen.getByRole("button", { name: "Start update" }) as HTMLButtonElement;
  expect(start.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Update confirmation"), { target: { value: "AKTUALIZUJ" } });
  expect(start.disabled).toBe(false);
  fireEvent.click(start);

  await vi.waitFor(() => {
    const call = fetchMock.mock.calls.find(([url, init]) =>
      String(url) === "/api/platform/release/update" && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(call).toBeTruthy();
    expect(JSON.parse(String((call?.[1] as RequestInit | undefined)?.body))).toEqual({
      targetVersion: "0.2.67",
      confirmation: "AKTUALIZUJ",
    });
  });
});


describe("#399 capacity prediction search, sort and pagination", () => {
  function capacityFixture() {
    const predictions = Array.from({length: 13},(_,index)=>({
      appId:`app-${String(index+1).padStart(2,"0")}`,
      predictedBytes:String((index+1)*1048576),
      p99Bytes:String(index*1048576),
      max7dBytes:String(index*1048576),
      confidence:(index+1)/20,
      recentOomEvents:0,
    }));
    const fetchMock=vi.fn(async (input: RequestInfo | URL) => String(input)==="/api/platform/capacity" ? json({predictions,nodes:[]}) : json([]));
    vi.stubGlobal("fetch",fetchMock);
    return fetchMock;
  }

  it("limits visible predictions to 10 per page, sorts highest first, and navigates between pages", async () => {
    capacityFixture();
    render(<PlatformInfrastructurePage section="capacity" />);
    const first=await screen.findByText("app-13");
    expect(first).toBeTruthy();
    expect(screen.queryByText("app-03")).toBeNull();
    expect(screen.getByText(/13 of 13 predictions/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"Next predictions"}));
    expect(screen.getByText("app-03")).toBeTruthy();
    expect(screen.queryByText("app-13")).toBeNull();
    expect(screen.getByRole("button",{name:"Next predictions"}).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button",{name:"Previous predictions"}));
    expect(screen.getByText("app-13")).toBeTruthy();
  });

  it("navigates back in one click after refreshed predictions shrink below a stale page index", async () => {
    let predictions = Array.from({length:25},(_,index)=>({
      appId:`app-${String(index+1).padStart(2,"0")}`,
      predictedBytes:String((index+1)*1048576),
      sampleCount:1, p99Bytes:"1048576", max7dBytes:"1048576", confidence:0.5, recentOomEvents:0,
    }));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      String(input)==="/api/platform/capacity" ? json({predictions,nodes:[]}) : json([])
    ));
    render(<PlatformInfrastructurePage section="capacity" />);
    await screen.findByText("app-25");
    fireEvent.click(screen.getByRole("button",{name:"Next predictions"}));
    fireEvent.click(screen.getByRole("button",{name:"Next predictions"}));
    expect(screen.getByText(/25 of 25 predictions · page 3 of 3/)).toBeTruthy();

    predictions=predictions.slice(0,12);
    fireEvent.click(screen.getByRole("button",{name:"Refresh capacity"}));
    await screen.findByText(/12 of 12 predictions · page 2 of 2/);
    expect(screen.getByText("app-02")).toBeTruthy();

    fireEvent.click(screen.getByRole("button",{name:"Previous predictions"}));
    expect(screen.getByText(/12 of 12 predictions · page 1 of 2/)).toBeTruthy();
    expect(screen.getByText("app-12")).toBeTruthy();
    expect(screen.queryByText("app-02")).toBeNull();
  });

  it("searches only existing platform-visible IDs, resets page and explains no matching records", async () => {
    const fetchMock=capacityFixture();
    render(<PlatformInfrastructurePage section="capacity" />);
    await screen.findByText("app-13");
    fireEvent.click(screen.getByRole("button",{name:"Next predictions"}));
    fireEvent.change(screen.getByRole("textbox",{name:/Find application ID/}),{target:{value:"app-07"}});
    expect(screen.getByText("app-07")).toBeTruthy();
    expect(screen.queryByText("app-06")).toBeNull();
    expect(screen.getByText(/1 of 13 predictions/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox",{name:/Find application ID/}),{target:{value:"missing-id"}});
    expect(screen.getByText("No matching applications")).toBeTruthy();
    expect(screen.queryByText("No prediction history yet")).toBeNull();
    const capacityCalls=fetchMock.mock.calls.filter(call=>String(call[0])==="/api/platform/capacity");
    expect(capacityCalls.length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.every(call=>!String(call[0]).includes("/tenants/"))).toBe(true);
  });

  it("supports accessible ID and confidence sorting without fetching private tenant data", async () => {
    capacityFixture();
    render(<PlatformInfrastructurePage section="capacity" />);
    await screen.findByText("app-13");
    fireEvent.change(screen.getByRole("combobox",{name:/Sort predictions/}),{target:{value:"app"}});
    expect(screen.getByText("app-01")).toBeTruthy();
    expect(screen.queryByText("app-13")).toBeNull();
    fireEvent.change(screen.getByRole("combobox",{name:/Sort predictions/}),{target:{value:"confidence"}});
    expect(screen.getByText("app-13")).toBeTruthy();
  });
});

describe("#399 capacity sample evidence never impersonates a measured zero", () => {
  function installCapacityApi(capacity: Record<string,unknown>) {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/platform/capacity") return json(capacity);
      return json([]);
    }));
  }

  it("distinguishes pre-growth headroom from deployable Hybrid budget (#500)", async () => {
    installCapacityApi({
      predictions: [], observations: "12", telemetryFresh: true,
      nodes: [{ nodeId: "node-a", nodeMemoryAvailableBytes: "42949672960", nodeMemoryTotalBytes: "68719476736" }],
      minimumNodeHeadroomBytes: "34359738368",
      hybridBudget: { deployableHeadroomBytes: "16106127360", predictedExistingGrowthBytes: "17179869184", inFlightPredictedBytes: "1073741824" },
    });
    render(<PlatformInfrastructurePage section="capacity" />);
    const summary = screen.getByRole("region", {name:"Capacity prediction summary"});
    expect(await within(summary).findByText("15 GiB")).toBeTruthy();
    expect(within(summary).getByText("32 GiB")).toBeTruthy();
    expect(within(summary).getByText("Hybrid deployable budget")).toBeTruthy();
    expect(within(summary).getByText("Pre-growth headroom")).toBeTruthy();
    expect(screen.getByText("Fresh published snapshot")).toBeTruthy();
  });

  it("does not present stale telemetry as a deployable Hybrid budget (#500)", async () => {
    installCapacityApi({
      predictions: [], observations: "12", telemetryFresh: false,
      nodes: [{ nodeId: "node-a", nodeMemoryAvailableBytes: "42949672960", nodeMemoryTotalBytes: "68719476736" }],
      minimumNodeHeadroomBytes: "34359738368", hybridBudget: null,
    });
    render(<PlatformInfrastructurePage section="capacity" />);
    expect(await screen.findByText("Unavailable or stale — Hybrid may fall back to Strict")).toBeTruthy();
    expect(screen.getByText("No usable Hybrid admission decision; Strict or fallback rules apply")).toBeTruthy();
  });

  it("shows Unlimited mode as not enforcing RAM admission", async () => {
    installCapacityApi({
      predictions: [], observations: "12", telemetryFresh: true,
      policy: { mode: "Unlimited" },
      nodes: [{ nodeId: "node-a", nodeMemoryAvailableBytes: "42949672960", nodeMemoryTotalBytes: "68719476736" }],
      minimumNodeHeadroomBytes: "34359738368", hybridBudget: null,
    });
    render(<PlatformInfrastructurePage section="capacity" />);
    const summary = screen.getByRole("region", {name:"Capacity prediction summary"});
    expect(await within(summary).findByText("Not enforced")).toBeTruthy();
    expect(within(summary).getByText(/RAM admission is disabled in Unlimited mode/)).toBeTruthy();
    expect(await screen.findAllByText("Unlimited")).not.toHaveLength(0);
    expect(screen.getByText("Not used in Unlimited mode")).toBeTruthy();
  });

  it("shows unavailable prediction and headroom without app samples or node telemetry", async () => {
    installCapacityApi({predictions:[],nodes:[],observations:"0",predictedDemandBytes:"0",minimumNodeHeadroomBytes:"0",nodePredictedP99Bytes:"0"});
    render(<PlatformInfrastructurePage section="capacity" />);
    const summary = screen.getByRole("region", {name:"Capacity prediction summary"});
    expect(await within(summary).findByText("No prediction history")).toBeTruthy();
    expect(within(summary).getByText(/zero is not a measured demand/)).toBeTruthy();
    expect(within(summary).getByText(/No current node telemetry/)).toBeTruthy();
    expect(screen.getByText("No samples")).toBeTruthy();
  });

  it("identifies policy fallback separately from measured P99 and seven-day peak", async () => {
    installCapacityApi({
      observations:"0", nodes:[],predictedDemandBytes:"536870912",nodePredictedP99Bytes:"0",
      predictions:[{appId:"app-no-samples",sampleCount:0,predictedBytes:"536870912",p99Bytes:"0",max7dBytes:"0",confidence:0.05,recentOomEvents:"0"}],
    });
    render(<PlatformInfrastructurePage section="capacity" />);
    const app = await screen.findByText("app-no-samples");
    const row = app.closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getByText("512 MiB (policy fallback)")).toBeTruthy();
    expect(within(row!).getAllByText("No samples").length).toBeGreaterThanOrEqual(3);
    expect(within(row!).getByText("5% · fallback")).toBeTruthy();
    expect(screen.getByText(/Conservative policy fallback; no positive measured memory demand/)).toBeTruthy();
  });

  it("keeps actual zero measurements when historical samples really exist", async () => {
    installCapacityApi({
      observations:"12",nodes:[],predictedDemandBytes:"536870912",nodePredictedP99Bytes:"0",
      predictions:[{appId:"app-sampled",sampleCount:12,predictedBytes:"536870912",usedPolicyFallback:true,p99Bytes:"0",max7dBytes:"0",confidence:0.6,recentOomEvents:"0"}],
    });
    render(<PlatformInfrastructurePage section="capacity" />);
    const app = await screen.findByText("app-sampled");
    const row = app.closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getAllByText("0 B")).toHaveLength(2);
    expect(within(row!).getByText("12")).toBeTruthy();
    expect(within(row!).getByText("512 MiB (policy fallback)")).toBeTruthy();
    expect(within(row!).getByText("60% · fallback")).toBeTruthy();

  });
});
