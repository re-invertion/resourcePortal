import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runRemoteLanDocker } from "./remote-lan-docker";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(),
  });
}

describe("remote LAN Docker runner", () => {
  afterEach(() => {
    vi.useRealTimers();
    spawnMock.mockReset();
  });

  it("resolves trimmed output and passes the configured Docker context", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const pending = runRemoteLanDocker(["service", "inspect", "demo"], {
      context: "ctx", label: "docker failed",
    });
    child.stdout.emit("data", Buffer.from(" value \n"));
    child.emit("close", 0, null);
    await expect(pending).resolves.toBe("value");
    expect(spawnMock).toHaveBeenCalledWith("docker",
      ["--context", "ctx", "service", "inspect", "demo"],
      { stdio: ["ignore", "pipe", "pipe"] });
  });

  it("sends SIGTERM then SIGKILL and guarantees rejection when a process never closes", async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const pending = runRemoteLanDocker(["service", "ps"], {
      label: "docker failed", timeoutMs: 100, killGraceMs: 1_000,
    });
    const settled = pending.then(() => "resolved", error => String(error));
    await vi.advanceTimersByTimeAsync(100);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(settled).resolves.toContain("timed out");
  });

  it("kills a process that exceeds the output limit", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const pending = runRemoteLanDocker(["service", "logs"], {
      label: "docker failed", maxOutputBytes: 12, killGraceMs: 50,
    });
    child.stdout.emit("data", Buffer.from("x".repeat(13)));
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    child.emit("close", null, "SIGTERM");
    await expect(pending).rejects.toThrow(/output limit exceeded/);
  });
});
