export type RollbackCertificate = {
  sourceVersion?: string;
  policy?: string;
  reason?: string;
  targetCommit?: string;
  workflowRunId?: number;
  kind?: string;
  candidateZitadelImage?: string;
  sourceZitadelImage?: string;
  actualDatabaseMigration?: boolean;
  previousImagesRestored?: boolean;
  injectedHealthFailure?: boolean;
  databaseSnapshotVerified?: boolean;
  databaseSnapshotRestored?: boolean;
  restoredSourceSchema?: boolean;
  previousApiReadWriteAfterRollback?: boolean;
  previousApiRuntimeReadyAfterRollback?: boolean;
  zitadelDatabaseRestored?: boolean;
  zitadelSourceRuntimeReadyAfterRollback?: boolean;
  zitadelSourceEventstoreVerified?: boolean;
  candidateZitadelRuntimeReadyBeforeRollback?: boolean;
};

export type ReleaseManifest = {
  version?: string;
  images?: { zitadel?: string };
  migrations?: {
    supportedFromVersions?: string[];
    rollbackCertifiedSources?: RollbackCertificate[];
    rollbackPolicy?: string;
    rollbackAssessment?: { reason?: string; sourceVersion?: string; targetCommit?: string };
    rollbackEvidence?: { kind?: string; sourceVersion?: string; workflowRunId?: number };
  };
};

export function upgradeSourceEligibility(manifest: ReleaseManifest | null, targetVersion: string | null, currentVersion: string) {
  const supportedFromVersions = manifest?.migrations?.supportedFromVersions;
  if (!manifest || !targetVersion || manifest.version !== targetVersion || !Array.isArray(supportedFromVersions) ||
      !supportedFromVersions.length || supportedFromVersions.length > 256 ||
      !supportedFromVersions.every((version) => typeof version === "string" && (version === "*" || /^\d+\.\d+\.\d+$/.test(version)))) {
    return { supportedFromVersions: [] as string[], sourceSupported: false, sourceSupportReason: "manifest-compatibility-unverified" };
  }
  if (!/^\d+\.\d+\.\d+$/.test(currentVersion)) {
    return { supportedFromVersions, sourceSupported: false, sourceSupportReason: "source-version-unknown" };
  }
  const supported = supportedFromVersions.includes(currentVersion) || supportedFromVersions.includes("*");
  return { supportedFromVersions, sourceSupported: supported, sourceSupportReason: supported ? "supported" : "unsupported-source-version" };
}

export type RollbackReason =
  | "available"
  | "release-feed-unavailable"
  | "manifest-missing"
  | "manifest-unavailable"
  | "manifest-invalid"
  | "policy-disallows-rollback"
  | "source-version-not-verified"
  | "tested-evidence-missing";

export type ReleaseTarget = {
  version: string;
  updateEligible: boolean;
  sourceSupported: boolean;
  supportedFromVersions: string[];
  sourceSupportReason: string;
  rollbackPolicy: string | null;
  automaticRollbackAvailable: boolean;
  rollbackReason: RollbackReason;
};

export function classifyReleaseRollback(
  manifest: ReleaseManifest,
  releaseVersion: string | null,
  currentVersion: string,
): { rollbackPolicy: string | null; automaticRollbackAvailable: boolean; rollbackReason: RollbackReason } {
  const policy = manifest.migrations?.rollbackPolicy;
  if (!releaseVersion || manifest.version !== releaseVersion ||
      !["none", "image-only", "tested"].includes(policy ?? "")) {
    return { rollbackPolicy: null, automaticRollbackAvailable: false, rollbackReason: "manifest-invalid" };
  }
  if (policy === "none") {
    return { rollbackPolicy: policy, automaticRollbackAvailable: false, rollbackReason: "policy-disallows-rollback" };
  }
  const assessment = manifest.migrations?.rollbackAssessment;
  const certificates = manifest.migrations?.rollbackCertifiedSources;
  if (certificates !== undefined) {
    if (!Array.isArray(certificates) || certificates.length === 0 ||
        !assessment || !/^[a-f0-9]{40}$/.test(assessment.targetCommit ?? "") ||
        new Set(certificates.map((certificate) => certificate.sourceVersion)).size !== certificates.length) {
      return { rollbackPolicy: policy ?? null, automaticRollbackAvailable: false, rollbackReason: "manifest-invalid" };
    }
    const certificate = certificates.find((item) => item.sourceVersion === currentVersion);
    if (!certificate) {
      return { rollbackPolicy: policy ?? null, automaticRollbackAvailable: false, rollbackReason: "source-version-not-verified" };
    }
    const requiredProofFlags: (keyof RollbackCertificate)[] = [
      "actualDatabaseMigration", "previousImagesRestored", "injectedHealthFailure", "databaseSnapshotVerified",
      "databaseSnapshotRestored", "restoredSourceSchema", "previousApiReadWriteAfterRollback",
      "previousApiRuntimeReadyAfterRollback", "zitadelDatabaseRestored",
      "zitadelSourceRuntimeReadyAfterRollback", "zitadelSourceEventstoreVerified",
      "candidateZitadelRuntimeReadyBeforeRollback",
    ];
    const verified = certificate.targetCommit === assessment.targetCommit &&
      certificate.kind === "real-upgrade-and-restore" &&
      Number.isSafeInteger(certificate.workflowRunId) && (certificate.workflowRunId ?? 0) > 0 &&
      certificate.candidateZitadelImage === manifest.images?.zitadel &&
      /^ghcr\.io\/zitadel\/zitadel@sha256:[a-f0-9]{64}$/.test(certificate.sourceZitadelImage ?? "") &&
      requiredProofFlags.every((key) => certificate[key] === true);
    if (!verified ||
        (certificate.policy === "image-only" && certificate.reason !== "no-resourceportal-database-schema-changes") ||
        (certificate.policy === "tested" && certificate.reason !== "verified-recovery-test") ||
        !["tested", "image-only"].includes(certificate.policy ?? "")) {
      return { rollbackPolicy: policy ?? null, automaticRollbackAvailable: false, rollbackReason: "tested-evidence-missing" };
    }
    return { rollbackPolicy: certificate.policy ?? null, automaticRollbackAvailable: true, rollbackReason: "available" };
  }
  if (assessment && (assessment.sourceVersion !== currentVersion ||
      !/^[a-f0-9]{40}$/.test(assessment.targetCommit ?? ""))) {
    return { rollbackPolicy: policy ?? null, automaticRollbackAvailable: false, rollbackReason: "source-version-not-verified" };
  }
  if (policy === "tested" &&
      (assessment?.reason !== "verified-recovery-test" ||
       manifest.migrations?.rollbackEvidence?.kind !== "real-upgrade-and-restore" ||
       manifest.migrations.rollbackEvidence.sourceVersion !== assessment.sourceVersion ||
       !Number.isInteger(manifest.migrations.rollbackEvidence.workflowRunId))) {
    return { rollbackPolicy: policy, automaticRollbackAvailable: false, rollbackReason: "tested-evidence-missing" };
  }
  if (policy === "image-only" && assessment &&
      assessment.reason !== "no-resourceportal-database-schema-changes") {
    return { rollbackPolicy: policy, automaticRollbackAvailable: false, rollbackReason: "manifest-invalid" };
  }
  return { rollbackPolicy: policy ?? null, automaticRollbackAvailable: true, rollbackReason: "available" };
}

export function normalizeVersion(tag: string | undefined) {
  if (!tag) return null;
  const value = tag.startsWith("v") ? tag.slice(1) : tag;
  return /^\d+\.\d+\.\d+$/.test(value) ? value : null;
}

export function compareVersions(left: string, right: string) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}
