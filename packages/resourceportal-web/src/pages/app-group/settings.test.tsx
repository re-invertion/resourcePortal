import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppGroupSettings } from "./settings";

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("AppGroupSettings destructive actions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("confirms before discarding pending draft changes", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const onReload = vi.fn().mockResolvedValue(undefined);

    render(<AppGroupSettings tenantId="t1" appGroupId="ag1" group={{ name: "Commerce", hasPendingChanges: true }} onReload={onReload} />);

    fireEvent.click(screen.getByRole("button", { name: "Discard pending changes" }));
    expect(screen.getByRole("dialog", { name: "Discard pending changes?" })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/tenants/t1/app-groups/ag1/discard-changes");
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("#559 redirects to the delete operation after the server accepts deletion", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    vi.stubGlobal("fetch", vi.fn(async () => json({ deleteOperation: { id: "op-delete", status: "Pending" } })));

    render(<AppGroupSettings tenantId="t1" appGroupId="ag1" group={{ name: "Commerce" }} onReload={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Delete App Group" }));
    const dialog = screen.getByRole("dialog", { name: "Delete App Group Commerce?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete App Group" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/tenants/t1/operations/op-delete"));
  });
});
