import { DeploymentStatus } from "@prisma/client";
import { vi } from "vitest";

// Unit-service fixtures model a live, matching pair; real lock/expiry semantics
// are verified separately against PostgreSQL. Unknown SQL is not treated as a lease.
export function liveDeploymentLeaseFixture(owner: string, status = DeploymentStatus.Deploying) {
  return {
    $queryRaw: vi.fn((strings: TemplateStringsArray) => {
      const sql = strings.join(" ");
      if (sql.includes('AS "operationExpiry"')) {
        const expiry = new Date(Date.now() + 60_000);
        return Promise.resolve([{ operationExpiry: expiry, deploymentExpiry: expiry,
          operationType: "APP_GROUP_DEPLOY", deploymentOwner: owner, deploymentStatus: status }]);
      }
      if (sql.includes("clock_timestamp()")) return Promise.resolve([{ now: new Date() }]);
      return Promise.resolve([]);
    }),
    operation: { update: vi.fn().mockResolvedValue({}) },
    operationEvent: { create: vi.fn().mockResolvedValue({}) },
  };
}
