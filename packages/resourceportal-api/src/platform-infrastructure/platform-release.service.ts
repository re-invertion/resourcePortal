import { BadRequestException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { AuthenticatedUser } from "../auth/types";
import { OperationsService } from "../operations/operations.service";
import { RequestPlatformUpdateDto } from "./dto/request-platform-update.dto";

import {
  classifyReleaseRollback,
  compareVersions,
  normalizeVersion,
  upgradeSourceEligibility,
  type ReleaseManifest,
  type ReleaseTarget,
  type RollbackReason,
} from "./platform-release-compatibility";

export { classifyReleaseRollback, upgradeSourceEligibility } from "./platform-release-compatibility";

type GithubRelease = {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: Array<{ name?: string; browser_download_url?: string }>;
};

const MAX_AVAILABLE_TARGETS = 30;
const MANIFEST_CACHE_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class PlatformReleaseService {
  private readonly manifestCache = new Map<string, { at: number; manifest: ReleaseManifest }>();

  constructor(
    private readonly config: ConfigService,
    private readonly operations: OperationsService,
  ) {}

  async status() {
    const currentVersion =
      this.config.get<string>("RESOURCEPORTAL_VERSION")?.trim() || "unknown";
    try {
      const releases = await this.releaseList();
      if (!Array.isArray(releases)) throw new Error("Release feed returned an invalid response");
      const published = releases.filter((release) => release.draft !== true && release.prerelease !== true);
      const latestVersion = published
        .map((release) => normalizeVersion(release.tag_name))
        .find((version) => version !== null) ?? null;

      const candidates = currentVersion === "unknown" ? [] : published
        .map((release) => ({ release, version: normalizeVersion(release.tag_name) }))
        .filter((entry): entry is { release: GithubRelease; version: string } =>
          entry.version !== null && compareVersions(entry.version, currentVersion) > 0)
        .sort((left, right) => compareVersions(right.version, left.version));
      // Releases normally certify only their immediate predecessor as an
      // upgrade source. A much older installation therefore needs the
      // *nearest* higher release, even when it is older than the newest
      // window. Keep the latest target for status/rollback plus the nearest
      // targets for a possible stepwise upgrade.
      const selected = candidates.length > MAX_AVAILABLE_TARGETS
        ? [candidates[0], ...candidates.slice(-(MAX_AVAILABLE_TARGETS - 1))]
        : candidates;
      const targets: ReleaseTarget[] = [];
      for (let index = 0; index < selected.length; index += 6) {
        targets.push(...await Promise.all(selected
          .slice(index, index + 6)
          .map(({ release, version }) => this.describeTarget(release, version, currentVersion))));
      }

      const latestTarget = targets.find((target) => target.version === latestVersion) ?? null;
      const sourceStatus = latestTarget ?? upgradeSourceEligibility(null, latestVersion, currentVersion);
      const rollbackStatus = latestTarget ?? {
        rollbackPolicy: null,
        automaticRollbackAvailable: false,
        rollbackReason: "manifest-missing" as const,
      };
      return {
        currentVersion,
        latestVersion,
        updateAvailable:
          currentVersion !== "unknown" &&
          latestVersion !== null &&
          compareVersions(latestVersion, currentVersion) > 0,
        releaseFeedAvailable: true,
        supportedFromVersions: sourceStatus.supportedFromVersions,
        sourceSupported: latestTarget?.sourceSupported ?? false,
        sourceSupportReason: sourceStatus.sourceSupportReason,
        updateEligible: currentVersion !== "unknown" && latestTarget?.updateEligible === true,
        availableTargets: targets,
        rollbackPolicy: rollbackStatus.rollbackPolicy,
        automaticRollbackAvailable: rollbackStatus.automaticRollbackAvailable,
        rollbackReason: rollbackStatus.rollbackReason,
      };
    } catch (error) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseFeedAvailable: false,
        supportedFromVersions: [], sourceSupported: false,
        sourceSupportReason: "release-feed-unavailable", updateEligible: false,
        availableTargets: [] as ReleaseTarget[],
        rollbackPolicy: null,
        automaticRollbackAvailable: false,
        rollbackReason: "release-feed-unavailable" as const,
        releaseFeedError:
          error instanceof Error ? error.message : "Release feed unavailable",
      };
    }
  }

  private async describeTarget(
    release: GithubRelease,
    version: string,
    currentVersion: string,
  ): Promise<ReleaseTarget> {
    const manifestUrl = release.assets?.find(
      (asset) => asset.name === "resourceportal-release-manifest.json",
    )?.browser_download_url;
    let manifest: ReleaseManifest | null = null;
    let manifestUnavailable = false;
    if (manifestUrl) {
      try {
        manifest = await this.cachedManifest(manifestUrl);
      } catch {
        manifestUnavailable = true;
      }
    }
    const source = upgradeSourceEligibility(manifest, version, currentVersion);
    const rollback = manifest
      ? classifyReleaseRollback(manifest, version, currentVersion)
      : { rollbackPolicy: null, automaticRollbackAvailable: false,
          rollbackReason: (manifestUnavailable ? "manifest-unavailable" : "manifest-missing") as RollbackReason };
    return {
      version,
      updateEligible: source.sourceSupported,
      sourceSupported: source.sourceSupported,
      supportedFromVersions: source.supportedFromVersions,
      sourceSupportReason: manifestUnavailable ? "manifest-unavailable" : source.sourceSupportReason,
      ...rollback,
    };
  }

  private async cachedManifest(url: string) {
    const cached = this.manifestCache.get(url);
    if (cached && Date.now() - cached.at < MANIFEST_CACHE_TTL_MS) return cached.manifest;
    const manifest = await this.fetchJson<ReleaseManifest>(url);
    this.manifestCache.set(url, { at: Date.now(), manifest });
    return manifest;
  }

  async requestUpdate(dto: RequestPlatformUpdateDto, actor: AuthenticatedUser) {
    if (dto.confirmation !== "AKTUALIZUJ") {
      throw new BadRequestException("Explicit update confirmation is required");
    }
    const currentVersion =
      this.config.get<string>("RESOURCEPORTAL_VERSION")?.trim() || "unknown";
    if (currentVersion !== "unknown" && compareVersions(dto.targetVersion, currentVersion) <= 0) {
      throw new BadRequestException("Target version must be newer than the current ResourcePortal version");
    }

    const release = await this.release(dto.targetVersion).catch((error) => {
      throw new ServiceUnavailableException(
        error instanceof Error ? error.message : "Target release could not be verified",
      );
    });
    const tagVersion = normalizeVersion(release.tag_name);
    if (tagVersion !== dto.targetVersion) {
      throw new BadRequestException("Target release does not match the requested version");
    }
    const manifestUrl = release.assets?.find(
      (asset) => asset.name === "resourceportal-release-manifest.json",
    )?.browser_download_url;
    if (!manifestUrl) {
      throw new ServiceUnavailableException("Target release has no ResourcePortal release manifest");
    }
    const manifest = await this.fetchJson<ReleaseManifest>(manifestUrl).catch(() => {
      throw new ServiceUnavailableException("Target release compatibility manifest unavailable");
    });
    const eligibility = upgradeSourceEligibility(manifest, dto.targetVersion, currentVersion);
    if (!eligibility.sourceSupported) {
      throw new BadRequestException(`Upgrade from ${currentVersion} to ${dto.targetVersion} is not supported (${eligibility.sourceSupportReason})`);
    }

    return this.operations.enqueue({
      type: "PLATFORM_RELEASE_UPDATE",
      tenantId: null,
      resourceType: "PlatformRelease",
      resourceId: null,
      actor,
      idempotencyKey: `platform-release-update:${dto.targetVersion}`,
      input: {
        targetVersion: dto.targetVersion,
        manifestUrl,
      },
      // Upgrades intentionally restart the worker more than once while
      // quiescing database clients and rolling out source/target services.
      // The executor always inspects the same operation-named updater and
      // never launches a second updater for a reclaimed lease.
      maxAttempts: 10,
    });
  }

  private repository() {
    return (
      this.config.get<string>("RESOURCEPORTAL_RELEASE_REPOSITORY")?.trim() ||
      "re-invertion/resourcePortal"
    );
  }

  private releaseList() {
    return this.fetchJson<GithubRelease[]>(
      `https://api.github.com/repos/${this.repository()}/releases?per_page=100`,
    );
  }

  private release(version: string) {
    return this.fetchJson<GithubRelease>(
      `https://api.github.com/repos/${this.repository()}/releases/tags/v${version}`,
    );
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "ResourcePortal",
    };
    const token = this.config.get<string>("RESOURCEPORTAL_GITHUB_TOKEN")?.trim();
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(`Release feed returned HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }
}
