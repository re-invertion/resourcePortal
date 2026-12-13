import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppGroupConfig } from "./config";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("AppGroupConfig destructive actions", () => {
  it("confirms in-app before deleting a reusable variable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/variables") && (!init?.method || init.method === "GET")) return json([{ id: "var1", name: "DATABASE_URL", description: "DB" }]);
      if ((path.endsWith("/secrets") || path.endsWith("/configs")) && (!init?.method || init.method === "GET")) return json([]);
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    render(<AppGroupConfig tenantId="t1" appGroupId="ag1" />);

    fireEvent.click(await screen.findByRole("button", { name: "Delete DATABASE_URL" }));
    expect(screen.getByRole("dialog", { name: "Delete DATABASE_URL?" })).toBeTruthy();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([_, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Delete variable" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([path, init]) => String(path).endsWith("/variables/var1") && (init as RequestInit | undefined)?.method === "DELETE")).toBe(true));
  });
});

it.each([
  ["variables", "Variables"],
  ["secrets", "Secrets"],
  ["configs", "Configs"],
])("distinguishes failed %s loading from an empty list and retries", async (kind, title) => {
  let requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.endsWith(`/${kind}`)) {
      requests++;
      return requests === 1
        ? json({ message: "service unavailable" }, 503)
        : json([]);
    }
    return json([]);
  }));
  render(<AppGroupConfig tenantId="t1" appGroupId="ag1" />);
  const errorText = `${title} could not be loaded. Existing items may still exist.`;
  expect(await screen.findByText(errorText)).toBeTruthy();
  expect(screen.queryByText(`No ${kind} yet`)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: `Retry ${kind}` }));
  await waitFor(() => expect(requests).toBe(2));
  expect(await screen.findByText(`No ${kind} yet`)).toBeTruthy();
  expect(screen.queryByText(errorText)).toBeNull();
});

it("guards modified configuration edits with in-app discard dialogs and route navigation", async () => {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json([]));
  vi.stubGlobal("fetch", fetchMock);
  render(<><a href="/tenants/t1/app-groups/ag1/networking">Networking</a><AppGroupConfig tenantId="t1" appGroupId="ag1" /></>);

  fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "DATABASE_URL" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("dialog", { name: "Discard unsaved changes?" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
  expect(screen.getByRole("textbox", { name: /Name/ })).toHaveProperty("value", "DATABASE_URL");

  const link = screen.getByRole("link", { name: "Networking" });
  fireEvent.click(link);
  expect(screen.getByRole("dialog", { name: "Leave this page?" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.queryByRole("textbox", { name: /Name/ })).toBeNull();
  expect(fetchMock.mock.calls.some(([, init]) => ["POST", "PATCH", "DELETE"].includes((init as RequestInit | undefined)?.method ?? ""))).toBe(false);
});

it.each([
  ["variables", 0, false],
  ["secrets", 1, true],
  ["configs", 2, false],
] as const)("preserves valid empty values while enforcing new secret value for %s", async (kind, index, needsValue) => {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json([]));
  vi.stubGlobal("fetch", fetchMock);
  render(<AppGroupConfig tenantId="t1" appGroupId="ag1" />);
  fireEvent.click(screen.getAllByRole("button", { name: "Add" })[index]);
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "entry" } });
  const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
  const value = screen.getByRole("textbox", { name: kind === "configs" ? "Content" : "Value" });
  expect(value.hasAttribute("required")).toBe(needsValue);
  expect(value.getAttribute("aria-required")).toBe(needsValue ? "true" : null);
  expect(create.disabled).toBe(needsValue);
  if (needsValue) {
    fireEvent.change(value, { target: { value: "secret-value" } });
    expect(create.disabled).toBe(false);
  }
  fireEvent.click(create);
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, opts]) =>
    String(url).endsWith(`/${kind}`) && opts?.method === "POST"
  )).toBe(true));
});

it("shows one leave dialog when multiple resource editors have unsaved changes", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json([])));
  const nativeConfirm = vi.spyOn(window, "confirm");
  render(<><a href="/tenants/t1/app-groups/ag1/networking">Networking</a><AppGroupConfig tenantId="t1" appGroupId="ag1" /></>);
  const addButtons = screen.getAllByRole("button", { name: "Add" });
  fireEvent.click(addButtons[0]);
  fireEvent.click(addButtons[1]);
  fireEvent.change(screen.getAllByRole("textbox", { name: /Name/ })[0], { target: { value: "FIRST" } });
  fireEvent.change(screen.getAllByRole("textbox", { name: /Name/ })[1], { target: { value: "SECOND" } });
  fireEvent.click(screen.getByRole("link", { name: "Networking" }));
  expect(screen.getAllByRole("dialog", { name: "Leave this page?" })).toHaveLength(1);
  expect(nativeConfirm).not.toHaveBeenCalled();
  nativeConfirm.mockRestore();
});
