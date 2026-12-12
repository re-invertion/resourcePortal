-- Expand-only: allow one NVIDIA GPU to back multiple SingleApps across tenants.
-- GpuAllocation becomes the authoritative per-application claim; the legacy
-- allocatedSingleAppId column remains as a compatibility projection.
CREATE TABLE "GpuAllocation" (
    "gpuUuid" VARCHAR(64) NOT NULL,
    "singleAppId" UUID NOT NULL,
    "allocatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GpuAllocation_pkey" PRIMARY KEY ("gpuUuid","singleAppId")
);
CREATE INDEX "GpuAllocation_singleAppId_idx" ON "GpuAllocation"("singleAppId");
ALTER TABLE "GpuAllocation" ADD CONSTRAINT "GpuAllocation_gpuUuid_fkey" FOREIGN KEY ("gpuUuid") REFERENCES "GpuDevice"("uuid") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GpuAllocation" ADD CONSTRAINT "GpuAllocation_singleAppId_fkey" FOREIGN KEY ("singleAppId") REFERENCES "SingleApp"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill every legacy exclusive assignment so existing deployments keep
-- their ownership evidence after the upgrade.
INSERT INTO "GpuAllocation" ("gpuUuid", "singleAppId", "allocatedAt")
SELECT "uuid", "allocatedSingleAppId", COALESCE("allocatedAt", CURRENT_TIMESTAMP)
FROM "GpuDevice"
WHERE "allocatedSingleAppId" IS NOT NULL
ON CONFLICT ("gpuUuid", "singleAppId") DO NOTHING;
