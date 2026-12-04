import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("quota CPU enforcement migration (#561)", () => {
  const sql = readFileSync(resolve(
    __dirname,
    "../../prisma/migrations/20261204170000_quota_cpu_unlimited/migration.sql",
  ), "utf8");
  const schema = readFileSync(resolve(__dirname, "../../prisma/schema.prisma"), "utf8");

  it("adds an explicit nullable enforcement flag where absence means finite limits", () => {
    expect(schema).toMatch(/model Quota \{[\s\S]*cpuUnlimited\s+Boolean\?/);
    expect(sql).toContain(`ADD COLUMN "cpuUnlimited" BOOLEAN`);
    expect(sql).not.toMatch(/NOT NULL|DEFAULT/i);
  });

  it("does not rewrite or clear existing finite CPU limits", () => {
    expect(sql).not.toMatch(/\b(?:UPDATE|DELETE|DROP|TRUNCATE)\b/i);
  });
});
