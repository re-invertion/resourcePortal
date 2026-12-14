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

  async listOperationsForResource(
    tenantId: string,
    resourceType: string,
    resourceId: string,
    limit = 100,
  ) {
    const safeLimit = Math.min(250, Math.max(1, Math.floor(limit)));
    return this.prisma.$queryRaw<OperationRecord[]>(Prisma.sql`
      SELECT *
      FROM "Operation"
      WHERE "tenantId" = ${tenantId}::uuid
        AND "resourceType" = ${resourceType}
        AND "resourceId" = ${resourceId}::uuid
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
      WITH exhausted AS MATERIALIZED (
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
            OR (
              "status" = 'RollingBack'::"OperationStatus"
              AND "input"->'rollbackReconciliation'->>'protocol' IN ('inspection-v1','restore-v1','restore-v2')
              AND "nextAttemptAt" <= NOW()
              AND (("leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL)
                   OR "leaseExpiresAt" <= NOW())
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
      ), failed_deployment AS (
        UPDATE "AppGroupDeployment" deployment
        SET
          "status" = 'Failed',
          "errorCode" = exhausted."errorCode",
          "errorMessage" = exhausted."errorMessage",
          "completedAt" = COALESCE(exhausted."completedAt", NOW()),
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "heartbeatAt" = NULL
        FROM exhausted
        WHERE exhausted."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND exhausted."resourceType" = 'AppGroupDeployment'
          AND exhausted."resourceId" = exhausted.id
          AND deployment.id = exhausted."resourceId"
          AND deployment.status = 'Deploying'
          AND deployment.phase IN ('Validating','PreparingArtifacts','GeneratingStack')
          AND (deployment."leaseOwner" IS NULL OR deployment."leaseExpiresAt" IS NULL OR deployment."leaseExpiresAt" <= NOW())
        RETURNING deployment.id, deployment.phase, deployment."errorCode", deployment."errorMessage"
      ), recorded_deployment_event AS (
        INSERT INTO "DeploymentEvent" ("id", "deploymentId", "phase", "level", "message")
        SELECT gen_random_uuid(), failed_deployment.id, failed_deployment.phase, 'Error', failed_deployment."errorMessage"
        FROM failed_deployment
        RETURNING id
      )
      SELECT * FROM exhausted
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
            OR (
              operation."status" = 'RollingBack'::"OperationStatus"
              AND operation."input"->'rollbackReconciliation'->>'protocol' IN ('inspection-v1','restore-v1','restore-v2')
              AND operation."nextAttemptAt" <= NOW()
              AND ((operation."leaseOwner" IS NULL AND operation."leaseExpiresAt" IS NULL)
                   OR operation."leaseExpiresAt" <= NOW())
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
        -- Never expose inspection-only work as Pending/Running to legacy workers.
        "status" = CASE WHEN operation."status" = 'RollingBack'::"OperationStatus"
          THEN 'RollingBack'::"OperationStatus" ELSE 'Running'::"OperationStatus" END,
        "attempt" = operation."attempt" + 1,
        "leaseOwner" = CASE WHEN operation."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK','APP_GROUP_START','APP_GROUP_STOP','APP_GROUP_RESTART','SINGLE_APP_START','SINGLE_APP_STOP','SINGLE_APP_RESTART')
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
      WITH locked_operation AS MATERIALIZED (
        SELECT * FROM "Operation"
        WHERE id = ${operationId}::uuid AND (status = 'Running'::"OperationStatus" OR
          (status = 'RollingBack'::"OperationStatus" AND "input"->'rollbackReconciliation'->>'protocol' IN ('inspection-v1','restore-v1','restore-v2')))
          AND "leaseOwner" = ${workerId}
        FOR UPDATE
      ), locked_deployment AS MATERIALIZED (
        SELECT d.id, d.status, d."leaseOwner", d."leaseExpiresAt"
        FROM "AppGroupDeployment" d JOIN locked_operation o
          ON o."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND o."resourceType" = 'AppGroupDeployment' AND o.id = d.id AND o."resourceId" = d.id
        FOR UPDATE OF d
      ), checked AS MATERIALIZED (
        SELECT o.*, clock_timestamp() AS checked_at
        FROM locked_operation o CROSS JOIN (SELECT count(*) FROM locked_deployment) locked
      ), eligible AS MATERIALIZED (
        SELECT * FROM checked o WHERE o."leaseExpiresAt" > o.checked_at
          AND (
            o."type" NOT IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
            OR EXISTS (
              SELECT 1 FROM locked_deployment d
              WHERE d.status NOT IN ('Deploying','RollingBack')
                OR (d."leaseOwner" IS NULL AND (d."leaseExpiresAt" IS NULL OR d."leaseExpiresAt" <= o.checked_at))
                OR (d."leaseOwner" = o."leaseOwner" AND d."leaseExpiresAt" > o.checked_at)
            )
          )
      ), renewed AS (
        UPDATE "Operation" o SET "heartbeatAt" = e.checked_at,
          "leaseExpiresAt" = e.checked_at + (${safeLeaseSeconds} * INTERVAL '1 second')
        FROM eligible e WHERE o.id = e.id
        RETURNING o.*
      ), deployment AS (
        UPDATE "AppGroupDeployment" d SET "heartbeatAt" = renewed."heartbeatAt",
          "leaseExpiresAt" = renewed."leaseExpiresAt"
        FROM renewed, eligible e
        WHERE renewed."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND renewed."resourceType" = 'AppGroupDeployment'
          AND renewed.id = d.id AND renewed."resourceId" = d.id AND e.id = d.id
          AND d."leaseOwner" = renewed."leaseOwner" AND d."leaseExpiresAt" > e.checked_at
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
      WITH locked_operation AS MATERIALIZED (
        SELECT id, "leaseExpiresAt" FROM "Operation"
        WHERE id = ${operationId}::uuid AND status = 'Running'::"OperationStatus"
          AND "leaseOwner" = ${workerId}
        FOR UPDATE
      ), checked AS MATERIALIZED (
        SELECT *, clock_timestamp() AS checked_at FROM locked_operation
      )
      UPDATE "Operation" operation
      SET
        "status" = ${status}::"OperationStatus",
        "result" = ${serializedResult}::jsonb,
        "resourceId" = COALESCE(${resourceId ?? null}::uuid, operation."resourceId"),
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = checked.checked_at,
        "completedAt" = checked.checked_at
      FROM checked
      WHERE operation.id = checked.id AND checked."leaseExpiresAt" > checked.checked_at
      RETURNING operation.*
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
      WITH locked_operation AS MATERIALIZED (
        SELECT * FROM "Operation"
        WHERE id = ${operationId}::uuid AND (status = 'Running'::"OperationStatus" OR
          (status = 'RollingBack'::"OperationStatus" AND "input"->'rollbackReconciliation'->>'protocol' IN ('inspection-v1','restore-v1','restore-v2')))
          AND "leaseOwner" = ${workerId}
        FOR UPDATE
      ), deployment_state AS MATERIALIZED (
        SELECT deployment.*
        FROM "AppGroupDeployment" deployment
        JOIN locked_operation operation
          ON operation."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND operation."resourceType" = 'AppGroupDeployment'
          AND operation."resourceId" = operation.id
          AND deployment.id = operation."resourceId"
        FOR UPDATE OF deployment
      ), checked AS MATERIALIZED (
        SELECT operation.*, deployment.status AS "deploymentStatus",
          deployment.phase AS "deploymentPhase", deployment."leaseOwner" AS "deploymentLeaseOwner",
          deployment."leaseExpiresAt" AS "deploymentLeaseExpiresAt", clock_timestamp() AS checked_at
        FROM locked_operation operation
        LEFT JOIN deployment_state deployment ON deployment.id = operation.id
      ), current_operation AS MATERIALIZED (
        SELECT * FROM checked WHERE "leaseExpiresAt" > checked_at
      ), failed_deployment AS (
        UPDATE "AppGroupDeployment" deployment
        SET
          "status" = 'Failed',
          "errorCode" = ${errorCode},
          "errorMessage" = ${errorMessage},
          "completedAt" = current.checked_at,
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "heartbeatAt" = NULL
        FROM current_operation current
        WHERE current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND current."resourceType" = 'AppGroupDeployment'
          AND current."resourceId" = current.id
          AND deployment.id = current."resourceId"
          AND current."deploymentStatus" = 'Deploying'
          AND current."deploymentPhase" IN ('Validating','PreparingArtifacts','GeneratingStack')
          AND current."deploymentLeaseOwner" = current."leaseOwner"
          AND current."deploymentLeaseExpiresAt" > current.checked_at
        RETURNING deployment.id, deployment.phase
      ), recorded_deployment_event AS (
        INSERT INTO "DeploymentEvent" ("id", "deploymentId", "phase", "level", "message")
        SELECT gen_random_uuid(), failed_deployment.id, failed_deployment.phase, 'Error', ${errorMessage}
        FROM failed_deployment
        RETURNING id
      )
      UPDATE "Operation" operation
      SET
        "status" = ${status}::"OperationStatus",
        "errorCode" = ${errorCode},
        "errorMessage" = ${errorMessage},
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "heartbeatAt" = checked.checked_at,
        "completedAt" = checked.checked_at
      FROM checked
      WHERE operation.id = checked.id AND checked."leaseExpiresAt" > checked.checked_at
      RETURNING operation.*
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
      WITH locked_operation AS MATERIALIZED (
        SELECT *
        FROM "Operation"
        WHERE "id" = ${operationId}::uuid
          AND ("status" = 'Running'::"OperationStatus" OR
               ("status" = 'RollingBack'::"OperationStatus" AND "input"->'rollbackReconciliation'->>'protocol' IN ('inspection-v1','restore-v1','restore-v2')))
          AND "leaseOwner" = ${workerId}
        FOR UPDATE
      ), deployment_state AS MATERIALIZED (
        SELECT deployment.id, deployment.status, deployment."leaseOwner", deployment."leaseExpiresAt"
        FROM "AppGroupDeployment" deployment
        JOIN locked_operation current
          ON current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND current."resourceType" = 'AppGroupDeployment'
          AND current."resourceId" = current."id"
          AND current."resourceId" = deployment.id
        FOR UPDATE OF deployment
      ), checked AS MATERIALIZED (
        SELECT current.*, clock_timestamp() AS checked_at
        FROM locked_operation current CROSS JOIN (SELECT count(*) FROM deployment_state) locked
      ), current_operation AS MATERIALIZED (
        SELECT * FROM checked current WHERE "leaseExpiresAt" > checked_at
          AND NOT EXISTS (
            SELECT 1 FROM "OperationEvent" event
            WHERE event."operationId" = current.id
              AND event.event = 'OrphanRestorationMutationBoundary'
              AND event.details->>'key' = current."input"->'rollbackReconciliation'->>'key'
          )
      ), released_deployment AS (
        UPDATE "AppGroupDeployment" deployment
        SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "heartbeatAt" = NULL
        FROM current_operation current
        WHERE current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
          AND current."resourceType" = 'AppGroupDeployment'
          AND current."resourceId" = current."id"
          AND deployment.id = current."resourceId"
          AND deployment."leaseOwner" = current."leaseOwner"
          AND deployment."leaseExpiresAt" > current.checked_at
          AND deployment.status IN ('Deploying','RollingBack')
        RETURNING deployment.id
      ), scheduled AS (
        UPDATE "Operation" operation
        SET
          "status" = CASE WHEN current."status" = 'RollingBack'::"OperationStatus"
            THEN 'RollingBack'::"OperationStatus" ELSE 'Pending'::"OperationStatus" END,
          "nextAttemptAt" = CASE
            WHEN ${errorCode} = 'DeploymentLeaseActive'
              AND EXISTS (
                SELECT 1 FROM deployment_state state
                WHERE state."leaseOwner" IS NOT NULL
                  AND state."leaseOwner" <> current."leaseOwner"
                  AND (state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" > current.checked_at)
              )
            THEN GREATEST(
              ${nextAttemptAt},
              COALESCE(
                (SELECT state."leaseExpiresAt" FROM deployment_state state
                 WHERE state."leaseOwner" IS NOT NULL
                   AND state."leaseOwner" <> current."leaseOwner"
                   AND state."leaseExpiresAt" > current.checked_at
                 LIMIT 1),
                current.checked_at + INTERVAL '5 minutes'
              )
            )
            ELSE ${nextAttemptAt}
          END,
          "attempt" = CASE
            WHEN current."type" IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
              AND current."resourceType" = 'AppGroupDeployment'
              AND current."resourceId" = current."id"
              AND ${errorCode} IN ('DeploymentRuntimeBusy','DeploymentLeaseActive','DeploymentPersistenceContention')
              THEN GREATEST(operation."attempt" - 1, 0)
            WHEN current."type" IN ('APP_GROUP_START','APP_GROUP_STOP','APP_GROUP_RESTART',
              'SINGLE_APP_START','SINGLE_APP_STOP','SINGLE_APP_RESTART')
              AND ${errorCode} = 'RuntimeGroupBusy'
              THEN GREATEST(operation."attempt" - 1, 0)
            ELSE operation."attempt"
          END,
          "errorCode" = ${errorCode},
          "errorMessage" = ${errorMessage},
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "heartbeatAt" = current.checked_at,
          "completedAt" = NULL
        FROM current_operation current
        WHERE operation."id" = current."id"
          AND operation."status" = current."status"
          AND operation."leaseOwner" = ${workerId}
          AND operation."leaseExpiresAt" > current.checked_at
          AND (
            current."type" NOT IN ('APP_GROUP_DEPLOY','APP_GROUP_ROLLBACK')
            OR EXISTS (SELECT 1 FROM released_deployment)
            -- Recovery may already have relinquished its lease. Require an
            -- exact, locked active deployment with no owner or live expiry.
            OR EXISTS (
              SELECT 1 FROM deployment_state state
              WHERE state.status IN ('Deploying','RollingBack')
                AND state."leaseOwner" IS NULL
                AND (state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" <= current.checked_at)
            )
            OR (
              ${errorCode} = 'DeploymentLeaseActive'
              AND EXISTS (
                SELECT 1 FROM deployment_state state
                WHERE state."leaseOwner" IS NOT NULL
                  AND state."leaseOwner" <> current."leaseOwner"
                  AND (state."leaseExpiresAt" IS NULL OR state."leaseExpiresAt" > current.checked_at)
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
  async requestRollbackReconciliation(tenantId: string, operationId: string, key: string, actor: AuthenticatedUser, restore = false, restoreHistoricalRuntimeIntent = false) {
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
      if (previous) {
        const previousProtocol = (previous.details as Record<string, unknown> | null)?.protocol;
        const previousIntent = (previous.details as Record<string, unknown> | null)?.restoreHistoricalRuntimeIntent === true;
        if ((previousProtocol === "restore-v1" || previousProtocol === "restore-v2") !== restore ||
            previousIntent !== restoreHistoricalRuntimeIntent) throw new ConflictException("ReconciliationIdempotencyModeMismatch");
        return { operation, queued: false };
      }
      if ((operation.status === "RolledBack" && deployment.status === "RolledBack") ||
          (operation.status === "Failed" && deployment.status === "Failed" &&
           operation.errorCode === "OrphanRuntimeAbsentVerified" && deployment.errorCode === "OrphanRuntimeAbsentVerified"))
        return { operation, queued: false };
      const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
      const now = clock.now;
      const activeLease = (owner: string | null, expiry: Date | null) =>
        (expiry !== null && expiry > now) || (owner !== null && expiry === null);
      if (activeLease(operation.leaseOwner, operation.leaseExpiresAt) ||
          activeLease(deployment.leaseOwner, deployment.leaseExpiresAt)) throw new ConflictException("DeploymentLeaseActive");
      if (!["Failed", "RollbackFailed"].includes(operation.status) ||
          !["Pending", "Deploying", "RollingBack"].includes(deployment.status) ||
          !["Ready", "Error"].includes(deployment.appGroup.status) ||
          operation.attempt >= 2147483647) throw new ConflictException("RollbackReconciliationNotEligible");
      // Restore only the last committed version, not an arbitrary requested
      // rollback target or the failed deployment itself. Preserve prior
      // phase/status in the durable request event.
      const latest = await tx.appGroupDeployment.findFirst({
        where: { appGroupId: deployment.appGroupId }, orderBy: { version: "desc" },
        select: { id: true },
      });
      const otherActive = await tx.appGroupDeployment.findFirst({
        where: { appGroupId: deployment.appGroupId, id: { not: deployment.id },
          status: { in: ["Pending", "Deploying", "RollingBack"] } },
        select: { id: true },
      });
      if (latest?.id !== deployment.id || otherActive) throw new ConflictException("RollbackReservationBoundaryUnverified");
      const targetVersion = deployment.appGroup.currentDeploymentVersion;
      const target = targetVersion === null ? null : await tx.appGroupDeployment.findFirst({
        where: { appGroupId: deployment.appGroupId, version: targetVersion, status: "Succeeded", stackConfig: { not: null } },
        select: { id: true },
      });
      if (targetVersion !== null && (!target || targetVersion >= deployment.version))
        throw new ConflictException("RollbackTargetUnverified");
      if (targetVersion === null && await tx.appGroupDeployment.findFirst({
        where: { appGroupId: deployment.appGroupId, status: { in: ["Succeeded", "RolledBack"] } },
        select: { id: true },
      })) throw new ConflictException("RollbackTargetUnverified");
      const marker = {
        protocol: restore ? "restore-v2" : "inspection-v1", restoreHistoricalRuntimeIntent, requestedAt: now.toISOString(), key, requestedBy: actor.id,
        targetId: target?.id ?? null, targetVersion, mode: target ? "previous-version" : "runtime-absent",
        sourceStatus: deployment.status, sourcePhase: deployment.phase,
        previousRollbackTargetVersion: deployment.rollbackTargetVersion,
      };
      const updated = await tx.operation.update({
        where: { id: operationId },
        data: {
          // Legacy workers only claim Pending/Running; keep this protocol
          // in RollingBack during queueing, execution, retry and lease expiry.
          status: "RollingBack", phase: "RollingBack", input: { ...(input as Prisma.InputJsonObject), rollbackReconciliation: marker },
          maxAttempts: operation.attempt + 1, nextAttemptAt: now,
          leaseOwner: null, leaseExpiresAt: null, completedAt: null,
        },
      });
      await tx.appGroupDeployment.update({
        where: { id: deployment.id },
        data: { status: "RollingBack", phase: "RollingBack", rollbackTargetVersion: targetVersion,
          leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null },
      });
      await tx.operationEvent.create({
        data: {
          operationId, phase: "RollingBack", level: "Info", event: "RollbackReconciliationRequested",
          message: restore ? "Authorized scoped orphan runtime restoration requested" : "Authorized inspection-only orphan deployment reconciliation requested",
          details: { ...marker, correlationId: deployment.correlationId, previousStatus: operation.status,
            previousErrorCode: operation.errorCode, previousErrorMessage: operation.errorMessage,
            previousAttempt: operation.attempt, previousMaxAttempts: operation.maxAttempts },
        },
      });
      await tx.auditLogEntry.create({ data: {
        tenantId, tenantName: deployment.appGroup.tenant.name,
        actor: actor.id, actorName: actor.displayName, action: restore ? "appgroup.orphan.restoration.requested" : "appgroup.rollback.reconciliation.requested",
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
  options?: { allowActorChangeOnReplay?: boolean },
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
    (!options?.allowActorChangeOnReplay && operation.createdBy !== input.createdBy) ||
    canonicalJson(operation.input) !== canonicalJson(input.input ?? {})
  )) {
    throw new ConflictException("Idempotency-Key was already used for a different operation");
  }
  return operation;
}

/**
 * Creates the APP_GROUP_DELETE operation or revives its idempotent row when the
 * previous attempt already reached a terminal state. The App Group delete
 * endpoint must never report success for a dead operation, and a repeated
 * DELETE must remain able to recover a stranded group without a duplicate row.
 */
export async function createOrRequeueAppGroupDeleteOperation(
  client: OperationSqlClient,
  input: CreateOperationInput,
) {
  const operation = await createOperationWithClient(client, input, {
    allowActorChangeOnReplay: true,
  });

  if (["Pending", "Running", "RollingBack"].includes(operation.status)) {
    return { operation, queued: false, recovered: false };
  }

  const maxAttempts = Math.max(
    operation.maxAttempts,
    Math.max(1, Math.floor(input.maxAttempts ?? 5)),
  );
  const rows = await client.$queryRaw<OperationRecord[]>(Prisma.sql`
    UPDATE "Operation"
    SET
      "status" = 'Pending'::"OperationStatus",
      "phase" = NULL,
      "attempt" = 0,
      "maxAttempts" = ${maxAttempts},
      "nextAttemptAt" = NOW(),
      "errorCode" = NULL,
      "errorMessage" = NULL,
      "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL,
      "heartbeatAt" = NULL,
      "startedAt" = NULL,
      "completedAt" = NULL,
      "result" = NULL
    WHERE "id" = ${operation.id}::uuid
      AND "tenantId" IS NOT DISTINCT FROM ${input.tenantId}::uuid
      AND "type" = ${input.type}
      AND "status" IN (
        'Succeeded'::"OperationStatus",
        'Failed'::"OperationStatus",
        'RolledBack'::"OperationStatus",
        'RollbackFailed'::"OperationStatus"
      )
    RETURNING *
  `);
  const requeued = rows[0];
  if (!requeued) {
    throw new ConflictException(
      "App Group deletion operation is already being recovered",
    );
  }

  await client.$queryRaw(Prisma.sql`
    INSERT INTO "OperationEvent" (
      "id", "operationId", "phase", "level", "event", "message", "details"
    ) VALUES (
      ${randomUUID()}::uuid, ${operation.id}::uuid, NULL, 'Info',
      'OperationRequeued',
      'Terminal operation revived for a repeated App Group delete request',
      ${JSON.stringify({
        previousStatus: operation.status,
        previousAttempt: operation.attempt,
        previousErrorCode: operation.errorCode,
      })}::jsonb
    )
  `);

  return { operation: requeued, queued: true, recovered: true };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
