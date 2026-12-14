import { AsyncLocalStorage } from "node:async_hooks";
import { ConflictException } from "@nestjs/common";
import { DeploymentStatus, type AppGroupDeployment, type Prisma } from "@prisma/client";

const executionSignal = new AsyncLocalStorage<AbortSignal>();
export function withDeploymentExecutionSignal<T>(signal: AbortSignal, callback: () => Promise<T>) {
  return executionSignal.run(signal, callback);
}

export function isDeploymentPersistenceContention(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === "string") {
      if (/lock timeout|could not obtain lock|deadlock detected|Transaction already closed|Transaction API error/i.test(current)) return true;
      continue;
    }
    if (typeof current !== "object") continue;
    const record = current as Record<string, unknown>;
    const code = typeof record.code === "string" ? record.code : undefined;
    if (code && ["P2028", "P2034", "55P03", "40001", "40P01"].includes(code)) return true;
    const message = typeof record.message === "string" ? record.message : undefined;
    if (message && /lock timeout|could not obtain lock|deadlock detected|Transaction already closed|Transaction API error/i.test(message)) return true;
    for (const key of ["meta", "cause", "error", "response"]) {
      if (record[key] !== undefined) pending.push(record[key]);
    }
  }
  return false;
}
export function assertDeploymentExecutionNotAborted() {
  if (executionSignal.getStore()?.aborted) deploymentLeaseLost();
}

export function deploymentLeaseLost(): never {
  throw Object.assign(new ConflictException("Deployment execution lease lost"), {
    code: "DeploymentLeaseLost", retryable: false,
  });
}

export async function databaseClock(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!row?.now) return deploymentLeaseLost();
  return row.now;
}

type LeaseRows = { operationExpiry: Date | null; deploymentExpiry: Date | null; operationType: string; deploymentOwner: string | null; deploymentStatus: DeploymentStatus };
export type DeploymentExecutionLease = { id: string; owner: string; expiresAt: Date; now: Date; operationType: string };

/** Lock in Operation -> Deployment order. Compare against wall clock only after
 * both locks are acquired. The caller must finish all DB writes in this tx. */
export async function lockDeploymentExecution(
  tx: Prisma.TransactionClient, id: string, owner: string | null,
  options: { terminal?: boolean; claiming?: boolean } = {},
): Promise<DeploymentExecutionLease> {
  assertDeploymentExecutionNotAborted();
  if (!owner) return deploymentLeaseLost();
  await tx.$queryRaw`SELECT id FROM "Operation" WHERE id = ${id}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "AppGroupDeployment" WHERE id = ${id}::uuid FOR UPDATE`;
  const [row] = await tx.$queryRaw<LeaseRows[]>`
    SELECT o."leaseExpiresAt" AS "operationExpiry", d."leaseExpiresAt" AS "deploymentExpiry",
      o.type AS "operationType", d."leaseOwner" AS "deploymentOwner", d.status AS "deploymentStatus"
    FROM "Operation" o JOIN "AppGroupDeployment" d ON d.id = o.id AND o."resourceId" = d.id
    JOIN "AppGroup" g ON g.id = d."appGroupId" AND g."tenantId" = o."tenantId"
    WHERE o.id = ${id}::uuid AND o.status = 'Running'::"OperationStatus"
      AND o."leaseOwner" = ${owner} AND o."resourceType" = 'AppGroupDeployment'
      AND o.type IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
      AND NOT (o.input ? 'rollbackReconciliation')
  `;
  const now = await databaseClock(tx);
  assertDeploymentExecutionNotAborted();
  if (!row?.operationExpiry || row.operationExpiry <= now) return deploymentLeaseLost();
  const active = row.deploymentStatus === DeploymentStatus.Deploying || row.deploymentStatus === DeploymentStatus.RollingBack;
  const terminal = [DeploymentStatus.Succeeded, DeploymentStatus.Failed, DeploymentStatus.RolledBack, DeploymentStatus.RollbackFailed]
    .some(status => status === row.deploymentStatus);
  if (options.claiming) {
    // Claims may take a Pending or expired deployment, but never a foreign
    // live owner. The recovery service performs the phase/status CAS.
    return { id, owner, expiresAt: row.operationExpiry, now, operationType: row.operationType };
  }
  if (options.terminal && terminal && row.deploymentOwner === null && row.deploymentExpiry === null)
    return { id, owner, expiresAt: row.operationExpiry, now, operationType: row.operationType };
  if (!active || row.deploymentOwner !== owner || !row.deploymentExpiry || row.deploymentExpiry <= now)
    return deploymentLeaseLost();
  return { id, owner, expiresAt: row.operationExpiry < row.deploymentExpiry ? row.operationExpiry : row.deploymentExpiry, now, operationType: row.operationType };
}

export async function assertExecutionLeaseCurrent(tx: Prisma.TransactionClient, lease: DeploymentExecutionLease) {
  assertDeploymentExecutionNotAborted();
  if (lease.expiresAt <= await databaseClock(tx)) return deploymentLeaseLost();
  assertDeploymentExecutionNotAborted();
}

/** The deployment row and group have been changed in this same transaction.
 * Persist the terminal mirror and event before committing either outcome. */
export async function finalizeDeploymentMirror(
  tx: Prisma.TransactionClient, lease: DeploymentExecutionLease, deployment: AppGroupDeployment,
) {
  const now = await databaseClock(tx);
  if (lease.expiresAt <= now || deployment.id !== lease.id) return deploymentLeaseLost();
  const status = deployment.status;
  if (status !== "Succeeded" && status !== "RolledBack" && status !== "Failed" && status !== "RollbackFailed")
    return deploymentLeaseLost();
  const success = status === "Succeeded" || status === "RolledBack";
  const result = {
    deploymentId: deployment.id, version: deployment.version, deploymentStatus: status,
    phase: deployment.phase, rollbackTargetVersion: deployment.rollbackTargetVersion,
  };
  await tx.operation.update({
    where: { id: lease.id, status: "Running", leaseOwner: lease.owner, leaseExpiresAt: { gt: now } },
    data: {
      status, phase: deployment.phase, result,
      errorCode: success ? null : deployment.errorCode,
      errorMessage: success ? null : deployment.errorMessage,
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now, completedAt: now,
    },
  });
  await tx.operationEvent.create({ data: {
    operationId: lease.id, phase: deployment.phase, level: success ? "Info" : "Error",
    event: success ? "ExecutionSucceeded" : "ExecutionFailed",
    message: "Deployment and Operation finalized atomically",
    details: result,
  } });
  await assertExecutionLeaseCurrent(tx, lease);
}

/** API enqueue takes the same fence as workers before any capacity lock.
 * A queued command must not enter the group during inspection/finalization. */
export async function tryLockRuntimeEnqueue(tx: Prisma.TransactionClient, appGroupId: string) {
  const key = "resourceportal:deployment-runtime:" + appGroupId;
  const [row] = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS "locked"`;
  if (!row?.locked) throw new ConflictException({ code: "AppGroupBusy", message: "AppGroup runtime fence is busy" });
}

export async function findQueuedGroupRuntimeOperations(tx: Prisma.TransactionClient, appGroupId: string) {
  return tx.operation.findMany({
    where: {
      type: { in: ["APP_GROUP_START", "APP_GROUP_STOP", "APP_GROUP_RESTART",
        "SINGLE_APP_START", "SINGLE_APP_STOP", "SINGLE_APP_RESTART", "APP_GROUP_DELETE"] },
      status: { in: ["Pending", "Running"] },
      OR: [{ resourceType: "AppGroup", resourceId: appGroupId },
        { input: { path: ["appGroupId"], equals: appGroupId } }],
    },
    select: { id: true }, take: 1,
  });
}
