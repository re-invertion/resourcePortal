import { ConfigService } from "@nestjs/config";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import {
  parseStorageNode,
  StackVolumeProvisionerService,
} from "./stack-volume-provisioner.service";

function dockerProcess(stdout = "", exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (stdout) child.stdout.write(stdout);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", exitCode, null);
  });
  return child;
}

function service(disabled = false) {
  const config = {
    get: vi.fn((key: string, fallback?: unknown) => {
      const values: Record<string, unknown> = {
        DOCKER_CONTEXT: "default",
        DOCKER_VOLUME_PROVISION_TIMEOUT_MS: 1000,
        RESOURCE_VOLUME_RUNTIME_ROOT: "/mnt/resourceportal/volumes",
        STORAGE_REMOTE_VALIDATION_IMAGE: "alpine:3.20",
        STORAGE_REMOTE_VALIDATION_ENABLED: disabled ? "false" : "true",
      };
      return values[key] ?? fallback;
    }),
  };
  return new StackVolumeProvisionerService(config as unknown as ConfigService);
}

describe("StackVolumeProvisionerService", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("parses Swarm storage readiness from node status and label", () => {
    expect(parseStorageNode("node-a|Ready|true|true")).toEqual({
      id: "node-a",
      ready: true,
      storageReady: true,
      volumesReady: true,
    });
    expect(parseStorageNode("node-b|Ready|true|false")).toEqual({
      id: "node-b",
      ready: true,
      storageReady: true,
      volumesReady: false,
    });
    expect(parseStorageNode("node-c|Down|true|true")).toEqual({
      id: "node-c",
      ready: false,
      storageReady: true,
      volumesReady: true,
    });
  });

  it("validates only Ready nodes carrying the volumes readiness label", async () => {
    spawnMock
      .mockImplementationOnce(() =>
        dockerProcess("node-a|Ready\nnode-b|Ready\nnode-c|Down\n"),
      )
      .mockImplementationOnce(() => dockerProcess("true|true\n"))
      .mockImplementationOnce(() => dockerProcess("true|false\n"))
      .mockImplementationOnce(() => dockerProcess("abcde12345abcde12345abcde\n"))
      .mockImplementationOnce(() => dockerProcess("Complete 1 second ago|\n"))
      .mockImplementationOnce(() => dockerProcess());

    await expect(
      service().provisionVolumes([
        {
          dockerVolumeName: "rp_vol_123",
          storagePath: "/srv/resource-portal/storage/volumes/tenant-a/volume-a",
        },
      ]),
    ).resolves.toMatchObject({ success: true });

    expect(spawnMock).toHaveBeenNthCalledWith(
      1,
      "docker",
      [
        "--context",
        "default",
        "node",
        "ls",
        "--format",
        "{{.ID}}|{{.Status}}",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      "docker",
      [
        "--context",
        "default",
        "node",
        "inspect",
        "--format",
        '{{index .Spec.Labels "rp.node.storage"}}|{{index .Spec.Labels "resourceportal.storage.volumes"}}',
        "node-a",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  });

  it("probes the canonical runtime root with a bind mount and storage constraint", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("node-a|Ready\n"))
      .mockImplementationOnce(() => dockerProcess("true|true\n"))
      .mockImplementationOnce(() => dockerProcess("abcde12345abcde12345abcde\n"))
      .mockImplementationOnce(() => dockerProcess("Complete 1 second ago|\n"))
      .mockImplementationOnce(() => dockerProcess());

    await expect(
      service().provisionVolumes([
        {
          dockerVolumeName: "rp_vol_123",
          storagePath: "/srv/resource-portal/storage/volumes/tenant-a/volume-a",
        },
      ]),
    ).resolves.toMatchObject({ success: true });

    const createCall = spawnMock.mock.calls.find((call) => {
      const args = call[1] as string[];
      return args.includes("service") && args.includes("create");
    });
    expect(createCall).toBeDefined();
    const createArgs = (createCall?.[1] as string[] | undefined) ?? [];
    const mountIndex = createArgs.indexOf("--mount");
    expect(createArgs[mountIndex + 1]).toBe(
      "type=bind,source=/mnt/resourceportal/volumes,target=/probe",
    );
    expect(createArgs).toContain("node.labels.rp.node.storage==true");
    expect(createArgs).toContain("node.labels.resourceportal.storage.volumes==true");
    expect(createArgs.join(" ")).not.toContain("volume-driver=local");
    expect(createArgs.join(" ")).not.toContain(":/rp/");
  });

  it("fails closed when no Ready storage node is eligible", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("node-a|Ready\nnode-b|Down\n"))
      .mockImplementationOnce(() => dockerProcess("true|false\n"));

    await expect(
      service().provisionVolumes([
        {
          dockerVolumeName: "rp_vol_123",
          storagePath: "/srv/resource-portal/storage/volumes/tenant-a/volume-a",
        },
      ]),
    ).resolves.toMatchObject({
      success: false,
      message: "No Ready Swarm nodes with Volume storage readiness",
    });
  });
});

describe("NFS probe setting must not weaken multi-node storage (#228)", () => {
  beforeEach(() => spawnMock.mockReset());

  it("preserves explicit no-NFS single-node behavior with isolated writable probe", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("node-a|Ready\n"))
      .mockImplementationOnce(() => dockerProcess("true|true\n"))
      .mockImplementationOnce(() => dockerProcess("abcde12345abcde12345abcde\n"))
      .mockImplementationOnce(() => dockerProcess("Complete 1 second ago|\n"))
      .mockImplementationOnce(() => dockerProcess());
    const result = await service(true).provisionVolumes([
      { dockerVolumeName: "rp_vol_1", storagePath: "/data/vol-1" },
    ]);
    expect(result.success).toBe(true);
    const createArgs = spawnMock.mock.calls.find((call) =>
      (call[1] as string[]).includes("create"),
    )?.[1] as string[] | undefined;
    const script = createArgs?.at(-1) ?? "";
    expect(script).toContain(".rp-single-node-write-probe");
    expect(script).not.toContain("StorageProbeNotNfs");
  });

  it("never skips shared-NFS guard when more than one node is eligible", async () => {
    spawnMock
      .mockImplementationOnce(() => dockerProcess("a|Ready\nb|Ready\n"))
      .mockImplementationOnce(() => dockerProcess("true|true\n"))
      .mockImplementationOnce(() => dockerProcess("true|true\n"));
    const result = await service(true).provisionVolumes([
      { dockerVolumeName: "rp_vol_1", storagePath: "/data/vol-1" },
    ]);
    expect(result.success).toBe(false);
    expect(result.message).toContain("cannot be disabled");
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });
});
