import { describe, expect, it } from "vitest";
import { isGpuSelectable } from "./gpu-selection";

describe("shared GPU selection", () => {
  it("allows a physically ready GPU already claimed by another app", () => {
    expect(isGpuSelectable({ uuid: "GPU-a", status: "Allocated", selectable: true })).toBe(true);
  });

  it("blocks a GPU whose runtime is unavailable even when allocated", () => {
    expect(isGpuSelectable({ uuid: "GPU-a", status: "Allocated", selectable: false })).toBe(false);
  });

  it("falls back to status for older API responses", () => {
    expect(isGpuSelectable({ uuid: "GPU-a", status: "Available" })).toBe(true);
    expect(isGpuSelectable({ uuid: "GPU-a", status: "Unavailable" })).toBe(false);
  });
});
