import { ConfigService } from "@nestjs/config";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StackConfigProvisionerService } from "./stack-config-provisioner.service";
import { StackSecretProvisionerService } from "./stack-secret-provisioner.service";
import { StackVolumeProvisionerService } from "./stack-volume-provisioner.service";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));
function processResult(stdout = "", code = 0) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
  });
  queueMicrotask(() => {
    child.stdout.end(stdout);
    child.stderr.end();
    child.emit("close", code, null);
  });
  return child;
}
const config = new ConfigService({ STORAGE_REMOTE_VALIDATION_ENABLED: "false" });
const lost = () => Promise.reject(new Error("lease lost"));
const volumes = [{ dockerVolumeName: "fixture", storagePath: "/fixture" }];
describe("SEC-06 artifact mutation fencing", () => {
  beforeEach(() => spawnMock.mockReset());
  it("denies secret create after inspection when authority was lost", async () => {
    spawnMock.mockImplementationOnce(() => processResult("", 1));
    await expect(new StackSecretProvisionerService(config).provisionSecrets(
      [{ dockerSecretName: "fixture", value: "fixture" }], lost,
    )).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
  it("denies config create after inspection when authority was lost", async () => {
    spawnMock.mockImplementationOnce(() => processResult("", 1));
    await expect(new StackConfigProvisionerService(config).provisionConfigs(
      [{ dockerConfigName: "fixture", content: "fixture" }], lost,
    )).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
  it("denies volume helper creation after node inspection", async () => {
    spawnMock.mockImplementationOnce(() => processResult("node-a|Ready\n"))
      .mockImplementationOnce(() => processResult("true|true\n"));
    await expect(new StackVolumeProvisionerService(config).provisionVolumes(volumes, lost)).rejects.toThrow("lease lost");
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
  it("denies stale helper removal after a completed probe", async () => {
    spawnMock.mockImplementationOnce(() => processResult("node-a|Ready\n"))
      .mockImplementationOnce(() => processResult("true|true\n"))
      .mockImplementationOnce(() => processResult("abcde12345abcde12345abcde\n"))
      .mockImplementationOnce(() => processResult("node-a|Complete 1 second ago|\n"));
    const guard = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lease lost"));
    await expect(new StackVolumeProvisionerService(config).provisionVolumes(volumes, guard)).rejects.toThrow("lease lost");
    expect(guard).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });
});
