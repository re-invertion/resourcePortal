import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("Web Console bootstrap", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/tenants");
  });

  it("renders on the server without browser location globals", () => {
    vi.stubGlobal("location", undefined);
    try {
      expect(() => renderToString(<App initialPath="/tenants/t1/app-groups" />)).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders controlled re-login when the BFF session is missing", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/health/upgrade"
      ? json({ updating: false }) : json({ error: { message: "Unauthorized" } }, 401)));
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Sign in to ResourcePortal" })).toBeTruthy();
  });

  for (const failure of ["http-503", "network"] as const) {
    it(`offers session verification retry for ${failure} without displaying login`, async () => {
      let attempts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/health/upgrade") return json({ updating: false });
        if (path === "/api/auth/me") {
          attempts += 1;
          if (attempts === 1) {
            if (failure === "network") throw new Error("Offline");
            return json({ error: { message: "Unavailable" } }, 503);
          }
          return json({ id: "u1", email: "user@example.test", status: "Active" });
        }
        if (path === "/api/tenants") return json([{ id: "t1", name: "Tenant", status: "Active" }]);
        return json({ error: { message: "Unexpected" } }, 404);
      });
      vi.stubGlobal("fetch", fetchMock);
      render(<App />);
      expect(await screen.findByRole("heading", { name: "Unable to verify your session" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Sign in to ResourcePortal" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Retry session check" }));
      expect(await screen.findByRole("heading", { name: "Choose a tenant" })).toBeTruthy();
      expect(attempts).toBe(2);
    });
  }

  it("recovers automatically when session verification fails temporarily (#551)", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/health/upgrade") return json({ updating: false });
      if (path === "/api/auth/me") {
        attempts += 1;
        return attempts === 1
          ? json({ error: { message: "Unavailable" } }, 503)
          : json({ id: "u1", email: "user@example.test", status: "Active" });
      }
      if (path === "/api/tenants") return json([{ id: "t1", name: "Tenant", status: "Active" }]);
      return json({ error: { message: "Unexpected" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Unable to verify your session" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Choose a tenant" }, { timeout: 4000 })).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it("keeps a verified session usable when a background re-check fails (#551)", async () => {
    let attempts = 0;
    let unavailable = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/health/upgrade") return json({ updating: false });
      if (path === "/api/auth/me") {
        attempts += 1;
        return unavailable
          ? json({ error: { message: "Unavailable" } }, 503)
          : json({ id: "u1", email: "user@example.test", status: "Active" });
      }
      if (path === "/api/tenants") return json([{ id: "t1", name: "Tenant", status: "Active" }]);
      return json({ error: { message: "Unexpected" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Choose a tenant" })).toBeTruthy();
    unavailable = true;
    act(() => { window.dispatchEvent(new Event("online")); });

    await waitFor(() => expect(attempts).toBe(2));
    expect(screen.queryByRole("heading", { name: "Unable to verify your session" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Choose a tenant" })).toBeTruthy();
  });

  it("offers tenant list retry when the workspaces request fails", async () => {
    let tenantAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/health/upgrade") return json({ updating: false });
      if (path === "/api/auth/me") return json({ id: "u1", email: "user@example.test", status: "Active" });
      if (path === "/api/tenants") {
        tenantAttempts += 1;
        if (tenantAttempts === 1) return json({ error: { message: "Unavailable" } }, 503);
        return json([{ id: "t1", name: "Tenant", status: "Active" }]);
      }
      return json({ error: { message: "Unexpected" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Unable to load your workspaces" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry loading tenants" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry loading tenants" }));
    expect(await screen.findByRole("heading", { name: "Choose a tenant" })).toBeTruthy();
    expect(tenantAttempts).toBe(2);
  });

  it("shows tenant selection for multiple active tenants", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ id: "u1", email: "u@example.test", displayName: "User", status: "Active" }))
      .mockResolvedValueOnce(json([{ id: "t1", name: "one", status: "Active" }, { id: "t2", name: "two", status: "Active" }]));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/health/upgrade" ? Promise.resolve(json({ updating: false })) : Reflect.apply(fetchMock, undefined, [input, init]) as Promise<Response>);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Choose a tenant" })).toBeTruthy();
    const workspaceAside = screen.getByTestId("auth-workspace-aside");
    const workspaceMain = screen.getByTestId("auth-workspace-main");
    expect(workspaceAside.parentElement?.className).toContain("xl:grid-cols-[552px_minmax(0,1fr)]");
    expect(workspaceMain.className).toContain("min-h-dvh");
    expect(workspaceMain.className).toContain("overflow-x-hidden");
    expect(screen.getAllByLabelText("ResourcePortal").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("R")).toBeNull();
    expect(screen.getByRole("button", { name: /create tenant/i })).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: /search tenants/i })).toBeTruthy();
    expect(screen.getByText("Tenants")).toBeTruthy();
    expect(screen.getByText(/signed in as/i)).toBeTruthy();
    expect(screen.getByText("u@example.test")).toBeTruthy();
    expect(screen.getByRole("link", { name: /one/ }).getAttribute("href")).toContain("/tenants/t1/overview");
    expect(screen.getByRole("link", { name: /two/ }).getAttribute("href")).toContain("/tenants/t2/overview");
    fireEvent.change(screen.getByRole("searchbox", { name: /search tenants/i }), { target: { value: "two" } });
    expect(screen.queryByRole("link", { name: /one/ })).toBeNull();
    expect(screen.getByRole("link", { name: /two/ })).toBeTruthy();
  });

  it("renders a normal document link for the only active tenant", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ id: "u1", email: "u@example.test", displayName: "User", status: "Active" }))
      .mockResolvedValueOnce(json([{ id: "t1", name: "one", status: "Active" }]));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/health/upgrade" ? Promise.resolve(json({ updating: false })) : Reflect.apply(fetchMock, undefined, [input, init]) as Promise<Response>);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Choose a tenant" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /one/ }).getAttribute("href")).toBe("/tenants/t1/overview");
  });

  it("exposes every required CreateTenantDto field and reviews the structured tenant payload before creation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ id: "u1", email: "u@example.test", displayName: "User", status: "Active" }))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ id: "t1", name: "demo", displayName: "Demo tenant", contactEmail: "owner@example.test", status: "Active" }, 201))
      .mockResolvedValueOnce(json([{ id: "t1", name: "demo", displayName: "Demo tenant", status: "Active" }]));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/health/upgrade" ? Promise.resolve(json({ updating: false })) : Reflect.apply(fetchMock, undefined, [input, init]) as Promise<Response>);
    render(<App />);

    await screen.findByRole("heading", { name: "Choose a tenant" });
    expect(screen.getByRole("heading", { name: "Create Tenant" })).toBeTruthy();
    expect(screen.queryByLabelText("Display name")).toBeNull();
    expect(screen.queryByText(/Stable name used to identify this resource/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Demo Tenant" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Demo Tenant");
    fireEvent.change(screen.getByLabelText("Contact email"), { target: { value: "not-an-email" } });
    expect(screen.getByRole("alert").textContent).toContain("valid email");
    // Formik schedules asynchronous schema validation on every edit. Wait
    // for the valid email to settle before submitting under a busy CI runner.
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Contact email"), { target: { value: "owner@example.test" } });
    });
    expect(screen.queryByRole("alert")).toBeNull();
    // Preserve the first edit across asynchronous validation and app refreshes.
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Demo Tenant");
    expect(screen.getByText(/Optional · Human-readable explanation/)).toBeTruthy();
    // Under a saturated CI runner React may not have committed the final
    // validation update yet. Assert the form is actually submittable before
    // clicking, rather than silently clicking a disabled button.
    const reviewButton = screen.getByRole("button", { name: "Review + create" });
    await vi.waitFor(() => expect(reviewButton.hasAttribute("disabled")).toBe(false));
    // The button can be enabled while Formik's async submit validation is
    // pending. Flush that work before asserting the review step.
    await act(async () => {
      fireEvent.click(reviewButton);
    });

    expect(await screen.findByRole("heading", { name: "Review configuration" }, { timeout: 15_000 })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Create Tenant" }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    const [, options] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(JSON.parse(String(options.body))).toEqual({
      displayName: "Demo Tenant",
      contactEmail: "owner@example.test",
      name: "demo-tenant",
    });
  }, 25_000);

  it("shows Platform Admin navigation only after the protected capability probe succeeds", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/auth/me") return json({ id: "u1", email: "u@example.test", displayName: "User", status: "Active" });
      if (path === "/api/tenants") return json([{ id: "t1", name: "one", status: "Active" }]);
      if (path === "/api/platform/maintenance") return json({ enabled: false });
      if (path === "/api/tenants/t1/memberships") return json([]);
      if (path === "/api/tenants/t1") return json({ id: "t1", name: "one", status: "Active" });
      if (path === "/api/tenants/t1/app-groups") return json([]);
      if (path === "/api/tenants/t1/billing") return json({ balanceCredits: "100", balancePln: "1", billingState: "Active", lowBalance: false });
      if (path === "/api/tenants/t1/volumes") return json([]);
      if (path === "/api/tenants/t1/operations") return json([]);
      return json({ error: { message: `Unexpected ${path}` } }, 404);
    });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/health/upgrade" ? Promise.resolve(json({ updating: false })) : Reflect.apply(fetchMock, undefined, [input, init]) as Promise<Response>);
    render(<App initialPath="/tenants/t1/overview" />);

    expect(await screen.findByRole("heading", { name: "Tenant Overview" })).toBeTruthy();
    expect(await screen.findByRole("navigation", { name: "Platform administration" })).toBeTruthy();
  });

  it("keeps Platform Admin navigation hidden when the protected capability probe is denied", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/auth/me") return json({ id: "u1", email: "u@example.test", displayName: "User", status: "Active" });
      if (path === "/api/tenants") return json([{ id: "t1", name: "one", status: "Active" }]);
      if (path === "/api/platform/maintenance") return json({ error: { message: "Forbidden" } }, 403);
      if (path === "/api/tenants/t1/memberships") return json([]);
      if (path === "/api/tenants/t1") return json({ id: "t1", name: "one", status: "Active" });
      if (path === "/api/tenants/t1/app-groups") return json([]);
      if (path === "/api/tenants/t1/billing") return json({ balanceCredits: "100", balancePln: "1", billingState: "Active", lowBalance: false });
      if (path === "/api/tenants/t1/volumes") return json([]);
      if (path === "/api/tenants/t1/operations") return json([]);
      return json({ error: { message: `Unexpected ${path}` } }, 404);
    });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/health/upgrade" ? Promise.resolve(json({ updating: false })) : Reflect.apply(fetchMock, undefined, [input, init]) as Promise<Response>);
    render(<App initialPath="/tenants/t1/overview" />);

    expect(await screen.findByRole("heading", { name: "Tenant Overview" })).toBeTruthy();
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([path]) => String(path) === "/api/platform/maintenance")).toBe(true));
    expect(screen.queryByRole("navigation", { name: "Platform administration" })).toBeNull();
  });

  it("keeps an authenticated unknown document route on a not-found view", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ id: "u1", email: "u@example.test", displayName: "User", status: "Active" }))
      .mockResolvedValueOnce(json([{ id: "t1", name: "one", status: "Active" }]));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/health/upgrade" ? Promise.resolve(json({ updating: false })) : Reflect.apply(fetchMock, undefined, [input, init]) as Promise<Response>);
    render(<App initialPath="/definitely-not-a-resource-portal-route" />);

    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Tenant" })).toBeNull();
  });
});

describe("tenant route access guard (#438)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    history.replaceState(null, "", "/tenants");
  });

  function stubTenantAccess(verify: () => Promise<Response>) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/health/upgrade") return json({ updating: false });
      if (path === "/api/auth/me") return json({ id: "u1", email: "user@example.test", status: "Active" });
      if (path === "/api/tenants") return json([{ id: "t1", name: "Secret Workspace", status: "Active" }]);
      if (path === "/api/tenants/t1") return verify();
      if (path === "/api/platform/maintenance") return json({ error: { message: "Forbidden" } }, 403);
      if (path === "/api/tenants/t1/app-groups") return json([]);
      if (path === "/api/tenants/t1/billing") return json({ balanceCredits: "10", balancePln: "1", billingState: "Active", lowBalance: false });
      if (path === "/api/tenants/t1/operations") return json([]);
      if (path === "/api/tenants/t1/volumes") return json([]);
      return json([]);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  for (const status of [403, 404]) {
    for (const path of ["/tenants/t1/overview", "/tenants/t1/applications"]) {
      it(`does not render tenant shell or disclose tenant metadata on ${status} for ${path}`, async () => {
        const requests = stubTenantAccess(async () => json({ error: { message: "Not authorized" } }, status));
        render(<App initialPath={path} />);
        expect(await screen.findByRole("heading", { name: "No access to this tenant" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "Choose a tenant" }).getAttribute("href")).toBe("/tenants");
        expect(document.body.textContent).not.toContain("Secret Workspace");
        expect(screen.queryByRole("navigation", { name: /tenant/i })).toBeNull();
        expect(screen.queryByRole("heading", { name: "Tenant Overview" })).toBeNull();
        expect(requests.mock.calls.some(([input]) => String(input) === "/api/tenants/t1/app-groups")).toBe(false);
      });
    }
  }

  it("renders a permitted tenant only after the protected tenant.read request succeeds", async () => {
    let grant!: (value: Response) => void;
    const deferred = new Promise<Response>(resolve => { grant = resolve; });
    stubTenantAccess(() => deferred);
    render(<App initialPath="/tenants/t1/overview" />);
    expect(await screen.findByText(/Loading tenant route/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Tenant Overview" })).toBeNull();
    grant(json({ id: "t1", name: "Secret Workspace", status: "Active" }));
    expect(await screen.findByRole("heading", { name: "Tenant Overview" })).toBeTruthy();
  });

  it("treats a network/server failure as a retriable error, not authorization denial", async () => {
    let attempts = 0;
    const requests = stubTenantAccess(async () => {
      attempts += 1;
      if (attempts === 1) return json({ error: { message: "Unavailable" } }, 503);
      return json({ id: "t1", name: "Secret Workspace", status: "Active" });
    });
    render(<App initialPath="/tenants/t1/overview" />);
    expect(await screen.findByRole("heading", { name: "Unable to verify tenant access" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "No access to this tenant" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry access check" }));
    expect(await screen.findByRole("heading", { name: "Tenant Overview" })).toBeTruthy();
    // The dashboard also loads tenant details after the gate grants access.
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(requests.mock.calls.filter(([input]) => String(input) === "/api/tenants/t1").length).toBeGreaterThanOrEqual(2);
  });
});
