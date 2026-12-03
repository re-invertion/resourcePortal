import { describe, expect, it } from "vitest";
import { CapacityPolicyService } from "./capacity-policy.service";

function service(mode?: string) {
  return new CapacityPolicyService({
    get: (key: string, fallback: unknown) =>
      key === "CAPACITY_MODE" && mode !== undefined ? mode : fallback,
  } as never);
}

describe("CapacityPolicyService modes", () => {
  it.each(["Strict", "Hybrid", "Unlimited"])("accepts %s from CAPACITY_MODE", (mode) => {
    expect(service(mode).current().mode).toBe(mode);
  });

  it("defaults unknown CAPACITY_MODE values to Hybrid", () => {
    expect(service("Bogus").current().mode).toBe("Hybrid");
  });

  it("allows switching to Unlimited through the policy setter", () => {
    const policy = service("Hybrid");
    expect(policy.set({ mode: "Unlimited" }).mode).toBe("Unlimited");
    expect(policy.current().mode).toBe("Unlimited");
  });

  it("rejects an unsupported mode", () => {
    const policy = service("Hybrid");
    expect(() => policy.set({ mode: "Nope" as never })).toThrow(
      "capacity mode must be Strict, Hybrid or Unlimited",
    );
  });
});
