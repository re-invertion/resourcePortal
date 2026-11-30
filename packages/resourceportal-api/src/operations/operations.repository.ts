import { ConflictException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "../auth/types";
import { PrismaService } from "../prisma/prisma.service";
import {
  AppendOperationEventInput,
  CreateOperationInput,
  OperationEventRecord,
  OperationRecord,
  OperationStatus,
} from "./operation.types";

@Injectable()
export class OperationsRepository {
  constructor(private readonly prisma: PrismaService) {}

  createOperation(input: CreateOperationInput) {
    return createOperationWithClient(this.prisma, input);
  }

  createOperationInTransaction(
    tx: Prisma.TransactionClient,
    input: CreateOperationInput,
  ) {
    return createOperationWithClient(tx, input);
  }

  async listOperations(tenantId: string, limit = 100) {
    const safeLimit = Math.min(250, Math.max(1, Math.floor(limit)));
    return this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "tenantId" = ${tenantId}::uuid
      ORDER BY "createdAt" DESC
      LIMIT ${safeLimit}
    `);
  }

  async listPlatformOperations(limit = 100) {
    const safeLimit = Math.min(250, Math.max(1, Math.floor(limit)));
    return this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "tenantId" IS NULL
      ORDER BY "createdAt" DESC
      LIMIT ${safeLimit}
    `);
  }

  async getOperation(tenantId: string, operationId: string) {
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "id" = ${operationId}::uuid
        AND "tenantId" = ${tenantId}::uuid
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  async getOperationById(operationId: string) {
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "id" = ${operationId}::uuid
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  async getPlatformOperation(operationId: string) {
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "id" = ${operationId}::uuid
        AND "tenantId" IS NULL
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  listEvents(operationId: string) {
    return this.prisma.$queryRaw<OperationEventRecord[]>(Prisma.sql`
      SELECT *
      FROM "OperationEvent"
      WHERE "operationId" = ${operationId}::uuid
      ORDER BY "timestamp" ASC, "id" ASC
    `);
  }

  async appendEvent(operationId: string, input: AppendOperationEventInput) {
    const details = input.details === undefined ? null : JSON.stringify(input.details);
    const rows = await this.prisma.$queryRaw<OperationEventRecord[]>(Prisma.sql`
      INSERT INTO "OperationEvent" (
        "id", "operationId", "phase", "level", "event", "message", "details"
      ) VALUES (
        ${randomUUID()}::uuid, ${operationId}::uuid, ${input.phase ?? null},
        ${input.level ?? "Info"}, ${input.event}, ${input.message},
        ${details}::jsonb
      )
      RETURNING *
    `);
    return rows[0] ?? null;
  }

  /** Expire never-claimed restarts without performing a potentially duplicated side effect. */
  async failStaleQueuedRestarts() {
    return this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      UPDATE "Operation"
      SET "status" = 'Failed'::"OperationStatus",
          "errorCode" = 'RestartQueueTimeout',
          "errorMessage" = 'SingleApp restart was not claimed within 10 minutes; no restart was executed',
          "completedAt" = NOW(), "heartbeatAt" = NOW(),
          "leaseOwner" = NULL, "leaseExpiresAt" = NULL
      WHERE "type" = 'SINGLE_APP_RESTART'
        AND "status" = 'Pending'::"OperationStatus"
        AND "attempt" = 0
        AND "nextAttemptAt" <= NOW() - INTERVAL '10 minutes'
      RETURNING *
    `);
  }

  async failExhaustedOperations() {
    return this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      UPDATE "Operation"
      SET
        "status" = 'Failed'::"OperationStatus",
        "errorCode" = CASE WHEN "type" = 'SINGLE_APP_RESTART'
          THEN 'RestartOutcomeUnknown' ELSE 'OperationAttemptsExhausted' END,
        "errorMessage" = CASE WHEN "type" = 'SINGLE_APP_RESTART'
          THEN 'SingleApp restart lease expired; execution may have occurred; automatic replay is disabled'
          ELSE 'Operation exhausted its execution attempts after retry or worker lease loss' END,
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NOW(),
        "completedAt" = NOW()
      WHERE "attempt" >= "maxAttempts"
        AND (
          ("status" = 'Pending'::"OperationStatus" AND "nextAttemptAt" <= NOW())
          OR (
            "status" = 'Running'::"OperationStatus"
            AND "leaseExpiresAt" IS NOT NULL
            AND "leaseExpiresAt" <= NOW()
          )
        )
        AND (
          "type" NOT IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          OR NOT EXISTS (
            SELECT 1 FROM "AppGroupDeployment" deployment
            WHERE deployment.id = "Operation"."resourceId"
              AND deployment.status IN ('Deploying','RollingBack')
              AND deployment."leaseOwner" IS NOT NULL
              AND (deployment."leaseExpiresAt" IS NULL OR deployment."leaseExpiresAt" > NOW())
          )
        )
      RETURNING *
    `);
  }

  async claimNext(workerId: string, leaseSeconds: number) {
    const safeLeaseSeconds = Math.max(15, Math.floor(leaseSeconds));
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      WITH candidate AS (
        SELECT "id"
        FROM "Operation" operation
        WHERE operation."attempt" < operation."maxAttempts"
          AND (
            (operation."status" = 'Pending'::"OperationStatus" AND operation."nextAttemptAt" <= NOW())
            OR (
              operation."status" = 'Running'::"OperationStatus"
              AND operation."leaseExpiresAt" IS NOT NULL
              AND operation."leaseExpiresAt" <= NOW()
            )
          )
          AND (
            operation."type" NOT IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
            OR NOT EXISTS (
              SELECT 1 FROM "AppGroupDeployment" deployment
              WHERE deployment.id = operation."resourceId"
                AND deployment.status IN ('Deploying','RollingBack')
                AND deployment."leaseOwner" IS NOT NULL
                AND (deployment."leaseExpiresAt" IS NULL OR deployment."leaseExpiresAt" > NOW())
            )
          )
        ORDER BY operation."nextAttemptAt" ASC, operation."createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE "Operation" AS operation
      SET
        "status" = 'Running'::"OperationStatus",
        "attempt" = operation."attempt" + 1,
        "leaseOwner" = CASE WHEN operation."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          THEN ${workerId + ":" + randomUUID()} ELSE ${workerId} END,
        "leaseExpiresAt" = NOW() + (${safeLeaseSeconds} * INTERVAL '1 second'),
        "heartbeatAt" = NOW(),
        "startedAt" = COALESCE(operation."startedAt", NOW()),
        "completedAt" = NULL
      FROM candidate
      WHERE operation."id" = candidate."id"
      RETURNING operation.*
    `);

    const operation = rows[0] ?? null;
    if (operation) {
      await this.appendEvent(operation.id, {
        phase: operation.phase,
        event: "OperationClaimed",
        message: `Operation claimed by worker ${workerId}`,
        details: { attempt: operation.attempt, workerId },
      });
    }
    return operation;
  }

  async heartbeat(operationId: string, workerId: string, leaseSeconds: number) {
    const safeLeaseSeconds = Math.max(15, Math.floor(leaseSeconds));
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      WITH renewed AS (
        UPDATE "Operation" SET "heartbeatAt" = NOW(),
          "leaseExpiresAt" = NOW() + (${safeLeaseSeconds} * INTERVAL '1 second')
        WHERE "id" = ${operationId}::uuid AND "status" = 'Running'::"OperationStatus"
          AND "leaseOwner" = ${workerId} AND "leaseExpiresAt" > NOW()
        RETURNING *
      ), deployment AS (
        UPDATE "AppGroupDeployment" d SET "heartbeatAt" = renewed."heartbeatAt",
          "leaseExpiresAt" = renewed."leaseExpiresAt"
        FROM renewed
        WHERE renewed."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND renewed."resourceType" = 'AppGroupDeployment'
          AND renewed.id = d.id AND renewed."resourceId" = d.id
          AND d."leaseOwner" = renewed."leaseOwner" AND d."leaseExpiresAt" > NOW()
          AND d.status IN ('Deploying','RollingBack')
        RETURNING d.id
      )
      SELECT * FROM renewed
    `);
    return rows[0] ?? null;
  }

  async markSucceeded(
    operationId: string,
    workerId: string,
    result: unknown,
    resourceId?: string | null,
    status: Extract<OperationStatus, "Succeeded" | "RolledBack"> = "Succeeded",
  ) {
    const serializedResult = result === undefined ? null : JSON.stringify(result);
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      UPDATE "Operation"
      SET
        "status" = ${status}::"OperationStatus",
        "result" = ${serializedResult}::jsonb,
        "resourceId" = COALESCE(${resourceId ?? null}::uuid, "resourceId"),
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NOW(),
        "completedAt" = NOW()
      WHERE "id" = ${operationId}::uuid
        AND "status" = 'Running'::"OperationStatus"
        AND "leaseOwner" = ${workerId}
        AND "leaseExpiresAt" > NOW()
      RETURNING *
    `);
    return rows[0] ?? null;
  }

  async markFailed(
    operationId: string,
    workerId: string,
    errorCode: string,
    errorMessage: string,
    status: Extract<OperationStatus, "Failed" | "RollbackFailed"> = "Failed",
  ) {
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      UPDATE "Operation"
      SET
        "status" = ${status}::"OperationStatus",
        "errorCode" = ${errorCode},
        "errorMessage" = ${errorMessage},
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NOW(),
        "completedAt" = NOW()
      WHERE "id" = ${operationId}::uuid
        AND "status" = 'Running'::"OperationStatus"
        AND "leaseOwner" = ${workerId}
        AND "leaseExpiresAt" > NOW()
      RETURNING *
    `);
    return rows[0] ?? null;
  }

  async scheduleRetry(
    operationId: string,
    workerId: string,
    nextAttemptAt: Date,
    errorCode: string,
    errorMessage: string,
  ) {
    // Relinquish a matching mirrored deployment lease atomically with the
    // Operation lease. A different live owner is never cleared: instead defer
    // until its lease expires and restore the attempt consumed by claimNext.
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      WITH current_operation AS MATERIALIZED (
        SELECT *
        FROM "Operation"
        WHERE "id" = ${operationId}::uuid
          AND "status" = 'Running'::"OperationStatus"
          AND "leaseOwner" = ${workerId}
          AND "leaseExpiresAt" > NOW()
        FOR UPDATE
      ), deployment_state AS MATERIALIZED (
        SELECT deployment.id, deployment.status, deployment."leaseOwner", deployment."leaseExpiresAt"
        FROM "AppGroupDeployment" deployment
        JOIN current_operation current
          ON current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND current."resourceType" = 'AppGroupDeployment'
          AND current."resourceId" = current."id"
          AND current."resourceId" = deployment.id
        FOR UPDATE OF deployment
      ), released_deployment AS (
        UPDATE "AppGroupDeployment" deployment
        SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "heartbeatAt" = NULL
        FROM current_operation current
        WHERE current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND current."resourceType" = 'AppGroupDeployment'
          AND current."resourceId" = current."id"
          AND deployment.id = current."resourceId"
          AND deployment."leaseOwner" = current."leaseOwner"
          AND deployment.status IN ('Deploying','RollingBack')
        RETURNING deployment.id
      ), scheduled AS (
        UPDATE "Operation" operation
        SET
          "status" = 'Pending'::"OperationStatus",
          "nextAttemptAt" = CASE
            WHEN ${errorCode} = 'DeploymentLeaseActive'
              AND EXISTS (
                SELECT 1 FROM deployment_state state
                WHERE state."leaseOwner" IS NOT NULL
                  AND state."leaseOwner" <> current."leaseOwner"
                  AND (state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" > NOW())
              )
            THEN GREATEST(
              ${nextAttemptAt},
              COALESCE(
                (SELECT state."leaseExpiresAt" FROM deployment_state state
                 WHERE state."leaseOwner" IS NOT NULL
                   AND state."leaseOwner" <> current."leaseOwner"
                   AND state."leaseExpiresAt" > NOW()
                 LIMIT 1),
                NOW() + INTERVAL '5 minutes'
              )
            )
            ELSE ${nextAttemptAt}
          END,
          "attempt" = CASE
            WHEN current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
              AND current."resourceType" = 'AppGroupDeployment'
              AND current."resourceId" = current."id"
              AND ${errorCode} IN ('DeploymentRuntimeBusy','DeploymentLeaseActive')
              THEN GREATEST(operation."attempt" - 1, 0)
            ELSE operation."attempt"
          END,
          "errorCode" = ${errorCode},
          "errorMessage" = ${errorMessage},
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "heartbeatAt" = NOW(),
          "completedAt" = NULL
        FROM current_operation current
        WHERE operation."id" = current."id"
          AND operation."status" = 'Running'::"OperationStatus"
          AND operation."leaseOwner" = ${workerId}
          AND operation."leaseExpiresAt" > NOW()
          AND (
            current."type" NOT IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
            OR EXISTS (SELECT 1 FROM released_deployment)
            -- Recovery may already have relinquished its lease. Require an
            -- exact, locked active deployment with no owner or live expiry.
            OR EXISTS (
              SELECT 1 FROM deployment_state state
              WHERE state.status IN ('Deploying','RollingBack')
                AND state."leaseOwner" IS NULL
                AND (state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" <= NOW())
            )
            OR (
              ${errorCode} = 'DeploymentLeaseActive'
              AND EXISTS (
                SELECT 1 FROM deployment_state state
                WHERE state."leaseOwner" IS NOT NULL
                  AND state."leaseOwner" <> current."leaseOwner"
                  AND (state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" > NOW())
              )
            )
          )
        RETURNING operation.*
      )
      SELECT * FROM scheduled
    `);
    return rows[0] ?? null;
  }

  /** Exact-ID, inspection-only recovery. The normal deployment retry remains forbidden. */
  async requestRollbackReconciliation(tenantId: string, operationId: string, key: string, actor: AuthenticatedUser) {
    return this.prisma.$transaction(async tx => {
      // Serialize all requests with claim/finalization of this exact Operation.
      const rows = await tx.$queryRaw<OperationRecord[]>(Prisma.sql`
        SELECT * FROM "Operation" WHERE "id" = ${operationId}::uuid
          AND "tenantId" = ${tenantId}::uuid FOR UPDATE
      `);
      const operation = rows[0];
      if (!operation || !["APP_GROUP_DEPLOY", "APP_GROUP_ROLLBACK"].includes(operation.type) ||
          operation.resourceType !== "AppGroupDeployment" || operation.resourceId !== operationId) return null;
      await tx.$queryRaw(Prisma.sql`
        SELECT d.id FROM "AppGroupDeployment" d JOIN "AppGroup" g ON g.id = d."appGroupId"
        WHERE d.id = ${operationId}::uuid AND g."tenantId" = ${tenantId}::uuid FOR UPDATE OF d
      `);
      const deployment = await tx.appGroupDeployment.findFirst({
        where: { id: operationId, appGroup: { tenantId } },
        include: { appGroup: { include: { tenant: true } } },
      });
      if (!deployment) return null;
      const input = operation.input as Record<string, unknown> | null;
      if (!input || input.deploymentId !== deployment.id || input.appGroupId !== deployment.appGroupId ||
          input.correlationId !== deployment.correlationId || input.version !== deployment.version ||
          deployment.appGroup.tenant.status !== "Active") throw new ConflictException("DeploymentCorrelationUnverified");
      // Reusing a prior idempotency key cannot create another attempt, even after failure.
      const previous = await tx.operationEvent.findFirst({
        where: { operationId, event: "RollbackReconciliationRequested", details: { path: ["key"], equals: key } },
      });
      if (previous || (operation.status === "RolledBack" && deployment.status === "RolledBack")) {
        return { operation, queued: false };
      }
      const now = new Date();
      const activeLease = (owner: string | null, expiry: Date | null) =>
        (expiry !== null && expiry > now) || (owner !== null && expiry === null);
      if (activeLease(operation.leaseOwner, operation.leaseExpiresAt) ||
          activeLease(deployment.leaseOwner, deployment.leaseExpiresAt)) throw new ConflictException("DeploymentLeaseActive");
      if (!["Failed", "RollbackFailed"].includes(operation.status) || deployment.status !== "RollingBack" ||
          deployment.phase !== "RollingBack" || deployment.rollbackTargetVersion === null ||
          operation.attempt >= 2147483647) throw new ConflictException("RollbackReconciliationNotEligible");
      const target = await tx.appGroupDeployment.findFirst({
        where: { appGroupId: deployment.appGroupId, version: deployment.rollbackTargetVersion, status: "Succeeded", stackConfig: { not: null } },
        select: { id: true },
      });
      if (!target || deployment.rollbackTargetVersion >= deployment.version) throw new ConflictException("RollbackTargetUnverified");
      const marker = { key, requestedBy: actor.id, targetId: target.id, targetVersion: deployment.rollbackTargetVersion };
      const updated = await tx.operation.update({
        where: { id: operationId },
        data: {
          status: "Pending", phase: "RollingBack", input: { ...(input as Prisma.InputJsonObject), rollbackReconciliation: marker },
          maxAttempts: operation.attempt + 1, nextAttemptAt: now,
          leaseOwner: null, leaseExpiresAt: null, completedAt: null,
        },
      });
      await tx.appGroupDeployment.update({
        where: { id: deployment.id },
        data: { leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null },
      });
      await tx.operationEvent.create({
        data: {
          operationId, phase: "RollingBack", level: "Info", event: "RollbackReconciliationRequested",
          message: "Authorized inspection-only rollback reconciliation requested",
          details: { ...marker, correlationId: deployment.correlationId, previousStatus: operation.status,
            previousErrorCode: operation.errorCode, previousErrorMessage: operation.errorMessage,
            previousAttempt: operation.attempt, previousMaxAttempts: operation.maxAttempts },
        },
      });
      await tx.auditLogEntry.create({ data: {
        tenantId, tenantName: deployment.appGroup.tenant.name,
        actor: actor.id, actorName: actor.displayName, action: "appgroup.rollback.reconciliation.requested",
        resourceType: "AppGroup", resourceId: deployment.appGroupId, resourceName: deployment.appGroup.name,
        result: "Success", correlationId: deployment.correlationId,
        changes: { deploymentId: deployment.id, ...marker },
      } });
      return { operation: updated as unknown as OperationRecord, queued: true };
    });
  }

  async retryFailedOperation(tenantId: string, operationId: string) {
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      UPDATE "Operation"
      SET
        "status" = 'Pending'::"OperationStatus",
        "attempt" = 0,
        "nextAttemptAt" = NOW(),
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NULL,
        "startedAt" = NULL,
        "completedAt" = NULL
      WHERE "id" = ${operationId}::uuid
        AND "tenantId" = ${tenantId}::uuid
        AND "status" IN (
          'Failed'::"OperationStatus",
          'RollbackFailed'::"OperationStatus"
        )
        AND ("type" <> 'SINGLE_APP_RESTART' OR
          ("errorCode" = 'RestartQueueTimeout' AND "attempt" = 0))
      RETURNING *
    `);
    return rows[0] ?? null;
  }

  async retryFailedPlatformOperation(operationId: string) {
    const rows = await this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      UPDATE "Operation"
      SET
        "status" = 'Pending'::"OperationStatus",
        "attempt" = 0,
        "nextAttemptAt" = NOW(),
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = NULL,
        "startedAt" = NULL,
        "completedAt" = NULL
      WHERE "id" = ${operationId}::uuid
        AND "tenantId" IS NULL
        AND "status" IN (
          'Failed'::"OperationStatus",
          'RollbackFailed'::"OperationStatus"
        )
      RETURNING *
    `);
    return rows[0] ?? null;
  }
}

type OperationSqlClient = Pick<Prisma.TransactionClient, "$queryRaw">;

export async function createOperationWithClient(
  client: OperationSqlClient,
  input: CreateOperationInput,
) {
  const id = randomUUID();
  const eventId = randomUUID();
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? 5));
  const resourceId = input.resourceId ?? null;
  const phase = input.phase ?? null;
  const payload = JSON.stringify(input.input ?? {});
  const idempotencyKey = input.idempotencyKey?.trim() || null;

  const rows = idempotencyKey
    ? await client.$queryRaw<OperationRecord[]>(Prisma.sql`
        WITH inserted AS (
          INSERT INTO "Operation" (
            "id", "type", "tenantId", "resourceType", "resourceId",
            "status", "phase", "createdBy", "createdByEmail",
            "createdByDisplayName", "input", "idempotencyKey",
            "maxAttempts", "nextAttemptAt"
          ) VALUES (
            ${id}::uuid, ${input.type}, ${input.tenantId}::uuid,
            ${input.resourceType}, ${resourceId}::uuid,
            'Pending'::"OperationStatus", ${phase}, ${input.createdBy}::uuid,
            ${input.createdByEmail}, ${input.createdByDisplayName},
            ${payload}::jsonb, ${idempotencyKey}, ${maxAttempts}, NOW()
          )
          ON CONFLICT DO NOTHING
          RETURNING *
        ), selected AS (
          SELECT * FROM inserted
          UNION ALL
          SELECT *
          FROM "Operation"
          WHERE "tenantId" IS NOT DISTINCT FROM ${input.tenantId}::uuid
            AND "type" = ${input.type}
            AND "idempotencyKey" = ${idempotencyKey}
            AND NOT EXISTS (SELECT 1 FROM inserted)
          LIMIT 1
        ), event_insert AS (
          INSERT INTO "OperationEvent" (
            "id", "operationId", "phase", "level", "event", "message", "details"
          )
          SELECT
            ${eventId}::uuid, "id", "phase", 'Info', 'OperationCreated',
            'Operation accepted and queued for worker execution', NULL
          FROM inserted
          RETURNING "id"
        )
        SELECT * FROM selected
      `)
    : await client.$queryRaw<OperationRecord[]>(Prisma.sql`
        WITH inserted AS (
          INSERT INTO "Operation" (
            "id", "type", "tenantId", "resourceType", "resourceId",
            "status", "phase", "createdBy", "createdByEmail",
            "createdByDisplayName", "input", "idempotencyKey",
            "maxAttempts", "nextAttemptAt"
          ) VALUES (
            ${id}::uuid, ${input.type}, ${input.tenantId}::uuid,
            ${input.resourceType}, ${resourceId}::uuid,
            'Pending'::"OperationStatus", ${phase}, ${input.createdBy}::uuid,
            ${input.createdByEmail}, ${input.createdByDisplayName},
            ${payload}::jsonb, NULL, ${maxAttempts}, NOW()
          )
          RETURNING *
        ), event_insert AS (
          INSERT INTO "OperationEvent" (
            "id", "operationId", "phase", "level", "event", "message", "details"
          )
          SELECT
            ${eventId}::uuid, "id", "phase", 'Info', 'OperationCreated',
            'Operation accepted and queued for worker execution', NULL
          FROM inserted
          RETURNING "id"
        )
        SELECT * FROM inserted
      `);

  let operation = rows[0];
  if (!operation && idempotencyKey) {
    const conflictRows = await client.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "tenantId" IS NOT DISTINCT FROM ${input.tenantId}::uuid
        AND "type" = ${input.type}
        AND "idempotencyKey" = ${idempotencyKey}
      LIMIT 1
    `);
    operation = conflictRows[0];
  }

  if (!operation) {
    throw new Error("Operation could not be created or resolved idempotently");
  }
  // Idempotency only applies to a replay of the same operation, not to
  // different resources or inputs accidentally sharing a client key.
  if (idempotencyKey && operation.id !== id && (
    operation.resourceType !== input.resourceType ||
    operation.resourceId !== resourceId ||
    operation.createdBy !== input.createdBy ||
    canonicalJson(operation.input) !== canonicalJson(input.input ?? {})
  )) {
    throw new ConflictException("Idempotency-Key was already used for a different operation");
  }
  return operation;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
