import { describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import type { OperationsService } from "../operations/operations.service";
import { PlatformReleaseService } from "./platform-release.service";

describe("PlatformReleaseService available targets", () => {
  // 38 newer releases guarantee that the only source-compatible target for
  // 0.2.200 (0.2.201) would be dropped by a naive newest-30 window.
  it("keeps the nearest eligible target when many newer releases exist", async () => {
    const config = {
      get: vi.fn((key: string) => key === "RESOURCEPORTAL_VERSION" ? "0.2.200" : undefined),
    };
    const versions = Array.from({ length: 38 }, (_, index) => `0.2.${201 + index}`);
    const assets = (version: string) => [{
      name: "resourceportal-release-manifest.json",
      browser_download_url: `https://github.com/re-invertion/resourcePortal/releases/download/v${version}/resourceportal-release-manifest.json`,
    }];
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (url.includes("/releases?per_page=100")) {
        return new Response(JSON.stringify(versions.slice().reverse().map((version) => ({
          tag_name: `v${version}`, assets: assets(version),
        }))), { status: 200 });
      }
      const version = /\/v(\d+\.\d+\.\d+)\//.exec(url)?.[1] ?? "0.0.0";
      const parts = version.split(".").map(Number);
      const previous = `${parts[0]}.${parts[1]}.${parts[2] - 1}`;
      return new Response(JSON.stringify({
        version,
        migrations: {
          rollbackPolicy: "image-only",
          supportedFromVersions: [version === "0.2.201" ? "0.2.200" : previous],
        },
      }), { status: 200 });
    }));
    const service = new PlatformReleaseService(
      config as unknown as ConfigService,
      { enqueue: vi.fn() } as unknown as OperationsService,
    );

    const status = await service.status();
    expect(status.availableTargets).toHaveLength(30);
    expect(status.availableTargets[0]).toMatchObject({ version: "0.2.238" });
    expect(status.availableTargets.find((target) => target.version === "0.2.201")).toMatchObject({
      updateEligible: true, sourceSupported: true, supportedFromVersions: ["0.2.200"],
    });
    expect(status.availableTargets.some((target) => target.updateEligible)).toBe(true);
    vi.unstubAllGlobals();
  });
});
