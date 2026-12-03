import { describe, expect, it } from "vitest";
import { couldDeploymentStillMountVolume, type VolumeDeploymentGroup } from "./deployed-volume-reference";

const id = "volume-a";
const snapshot = (volumeIds: string[]) => JSON.stringify({
  singleApps: [{ volumes: volumeIds.map((volumeId) => ({ volumeId })) }],
});
function group(current: string[], old: string[] = []): VolumeDeploymentGroup {
  return {
    currentDeploymentVersion: 2, driftStatus: "InSync",
    lastObservedAt: new Date("2026-10-10T12:30:00Z"),
    deployments: [
      { version: 1, status: "Succeeded", stackConfig: snapshot(old),
        completedAt: new Date("2026-10-09T12:00:00Z") },
      { version: 2, status: "Succeeded", stackConfig: snapshot(current),
        completedAt: new Date("2026-10-10T12:00:00Z") },
    ],
  };
}

describe("deployed volume deletion protection (#254)", () => {
  it("rejects deletion after draft detach while deployed snapshot still mounts volume", () => {
    expect(couldDeploymentStillMountVolume([group([id])], id)).toBe(true);
  });
  it("permits deletion only after new deployment removes volume and runtime converges", () => {
    expect(couldDeploymentStillMountVolume([group([], [id])], id)).toBe(false);
    expect(couldDeploymentStillMountVolume([{
      ...group([], [id]), driftStatus: "Drifted",
    }], id)).toBe(true);
    expect(couldDeploymentStillMountVolume([{
      ...group([], [id]), lastObservedAt: new Date("2026-10-10T11:59:59Z"),
    }], id)).toBe(true);
  });
  it("blocks active deployments that could still mount the volume", () => {
    for (const status of ["Pending", "Deploying", "RollingBack"]) {
      expect(couldDeploymentStillMountVolume([{
        ...group([]), deployments: [...group([]).deployments, {
          version: 3, status, stackConfig: snapshot([id]),
        }],
      }], id)).toBe(true);
    }
    for (const status of ["Pending", "Deploying", "RollingBack"]) {
      // Unknown in-flight snapshots remain fail-closed.
      expect(couldDeploymentStillMountVolume([{
        ...group([]), deployments: [...group([]).deployments, {
          version: 3, status, stackConfig: null,
        }],
      }], id)).toBe(true);
    }
  });

  it("does not block unrelated in-flight snapshots or terminal rollback failures", () => {
    for (const status of ["Pending", "Deploying", "RollingBack", "RollbackFailed"]) {
      expect(couldDeploymentStillMountVolume([{
        ...group([]), deployments: [...group([]).deployments, {
          version: 3, status, stackConfig: snapshot([]),
        }],
      }], id)).toBe(false);
    }
  });

  it("does not block deletion for an unrelated historical rollback failure", () => {
    expect(couldDeploymentStillMountVolume([{
      currentDeploymentVersion: 2,
      driftStatus: "InSync",
      lastObservedAt: new Date("2026-10-10T12:30:00Z"),
      deployments: [
        { version: 1, status: "RollbackFailed", stackConfig: snapshot(["other-volume"]) },
        { version: 2, status: "Succeeded", stackConfig: snapshot(["other-volume"]),
          completedAt: new Date("2026-10-10T12:00:00Z") },
      ],
    }], id)).toBe(false);
  });

  it("blocks a referenced rollback failure even when currentDeploymentVersion still points at an older success", () => {
    expect(couldDeploymentStillMountVolume([{
      currentDeploymentVersion: 2,
      driftStatus: "InSync",
      lastObservedAt: new Date("2026-10-10T12:30:00Z"),
      deployments: [
        { version: 2, status: "Succeeded", stackConfig: snapshot([]),
          completedAt: new Date("2026-10-10T12:00:00Z") },
        { version: 3, status: "RollbackFailed", stackConfig: snapshot([id]),
          completedAt: new Date("2026-10-10T12:10:00Z") },
      ],
    }], id)).toBe(true);
  });

  it("unblocks a referenced rollback failure after a newer successful deployment without the volume", () => {
    expect(couldDeploymentStillMountVolume([{
      currentDeploymentVersion: 4,
      driftStatus: "InSync",
      lastObservedAt: new Date("2026-10-10T12:40:00Z"),
      deployments: [
        { version: 2, status: "Succeeded", stackConfig: snapshot([]),
          completedAt: new Date("2026-10-10T12:00:00Z") },
        { version: 3, status: "RollbackFailed", stackConfig: snapshot([id]),
          completedAt: new Date("2026-10-10T12:10:00Z") },
        { version: 4, status: "Succeeded", stackConfig: snapshot([]),
          completedAt: new Date("2026-10-10T12:20:00Z") },
      ],
    }], id)).toBe(false);
  });

  it("blocks a rollback failure whose rollback target snapshot mounts the volume", () => {
    expect(couldDeploymentStillMountVolume([{
      currentDeploymentVersion: 1,
      driftStatus: "InSync",
      lastObservedAt: new Date("2026-10-10T12:30:00Z"),
      deployments: [
        { version: 1, status: "Succeeded", stackConfig: snapshot([]),
          completedAt: new Date("2026-10-10T12:00:00Z") },
        { version: 2, status: "Succeeded", stackConfig: snapshot([id]),
          completedAt: new Date("2026-10-10T12:05:00Z") },
        { version: 4, status: "RollbackFailed", stackConfig: snapshot([]),
          rollbackTargetVersion: 2, completedAt: new Date("2026-10-10T12:10:00Z") },
      ],
    }], id)).toBe(true);
  });

  it("fails closed when a rollback failure targets an unknown deployment", () => {
    expect(couldDeploymentStillMountVolume([{
      currentDeploymentVersion: 1,
      deployments: [
        { version: 1, status: "Succeeded", stackConfig: snapshot([]),
          completedAt: new Date("2026-10-10T12:00:00Z") },
        { version: 2, status: "RollbackFailed", stackConfig: snapshot([]),
          rollbackTargetVersion: 99, completedAt: new Date("2026-10-10T12:10:00Z") },
      ],
    }], id)).toBe(true);
  });

  it("still blocks deletion when the current deployment is a rollback failure", () => {
    expect(couldDeploymentStillMountVolume([{
      currentDeploymentVersion: 2,
      driftStatus: "InSync",
      lastObservedAt: new Date("2026-10-10T12:30:00Z"),
      deployments: [
        { version: 2, status: "RollbackFailed", stackConfig: snapshot([id]) },
      ],
    }], id)).toBe(true);
  });

  it("blocks ambiguous snapshots and empty deployment lists", () => {
    expect(couldDeploymentStillMountVolume([{
      ...group([]), deployments: [
        { version: 2, status: "Succeeded", stackConfig: "{broken json" },
      ],
    }], id)).toBe(true);
    expect(couldDeploymentStillMountVolume([{
      ...group([]), deployments: [],
    }], id)).toBe(true);
  });
  it("does not treat detached drafts or historical volumes as active after convergence", () => {
    expect(couldDeploymentStillMountVolume([], id)).toBe(false);
    expect(couldDeploymentStillMountVolume([group(["other-volume"])], id)).toBe(false);
    expect(couldDeploymentStillMountVolume([group([], [id])], id)).toBe(false);
  });
});
