-- Nullable on purpose: no stored value means finite aggregate CPU enforcement,
-- so existing tenants keep their numeric CPU limit. NULL is an expand-only
-- addition (old runtimes can still write rows); new quota writes set false.
ALTER TABLE "Quota"
  ADD COLUMN "cpuUnlimited" BOOLEAN;
