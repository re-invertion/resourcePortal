import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { AuthenticatedUser } from "../auth/types";
import { OperationEventBus } from "./operation-event-bus";
import type { OperationRecord, OperationType } from "./operation.types";
import { OperationsRepository } from "./operations.repository";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type EnqueueOperationInput = {
  type: OperationType;
  tenantId: string | null;
  resourceType: string;
  resourceId?: string | null;
  actor: AuthenticatedUser;
  input?: unknown;
  idempotencyKey?: string | null;
  maxAttempts?: number;
};

@Injectable()
export class OperationsService {
  constructor(
    private readonly repository: OperationsRepository,
    private readonly eventBus?: OperationEventBus,
  ) {}

  async enqueue(input: EnqueueOperationInput) {
    const operation = await this.repository.createOperation({
      type: input.type,
      tenantId: input.tenantId,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      createdBy: input.actor.id,
      createdByEmail: input.actor.email,
      createdByDisplayName: input.actor.displayName,
      input: input.input ?? {},
      idempotencyKey: input.idempotencyKey ?? null,
      maxAttempts: input.maxAttempts,
    });
    await this.publish(operation, "OperationCreated");
    return operation;
  }

  list(
    tenantId: string,
    filters: { resourceType?: string; resourceId?: string; limit?: string } = {},
  ) {
    const limit = filters.limit === undefined ? undefined : Number(filters.limit);
    if (filters.resourceType || filters.resourceId) {
      if (!filters.resourceType || !filters.resourceId) {
        throw new BadRequestException(
          "resourceType and resourceId must be provided together",
        );
      }
      if (!UUID_PATTERN.test(filters.resourceId)) {
        throw new BadRequestException("resourceId must be a UUID");
      }
      return this.repository.listOperationsForResource(
        tenantId,
        filters.resourceType,
        filters.resourceId,
        Number.isFinite(limit) ? limit : undefined,
      );
    }
    return this.repository.listOperations(
      tenantId,
      Number.isFinite(limit) ? limit : undefined,
    );
  }

  listPlatform() {
    return this.repository.listPlatformOperations();
  }

  async get(tenantId: string, operationId: string) {
    const operation = await this.repository.getOperation(tenantId, operationId);
    if (!operation) {
      throw new NotFoundException("Operation not found");
    }
    return operation;
  }

  async events(tenantId: string, operationId: string) {
    await this.get(tenantId, operationId);
    return this.repository.listEvents(operationId);
  }

  async getPlatform(operationId: string) {
    const operation = await this.repository.getPlatformOperation(operationId);
    if (!operation) {
      throw new NotFoundException("Operation not found");
    }
    return operation;
  }

  async eventsPlatform(operationId: string) {
    await this.getPlatform(operationId);
    return this.repository.listEvents(operationId);
  }

  async reconcileRollback(tenantId: string, operationId: string, key: string | undefined, actor: AuthenticatedUser) {
    if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
      throw new BadRequestException("A valid Idempotency-Key is required");
    }
    const result = await this.repository.requestRollbackReconciliation(tenantId, operationId, key, actor);
    if (!result) throw new NotFoundException("Deployment Operation not found");
    if (result.queued) await this.publish(result.operation, "RollbackReconciliationRequested");
    return result.operation;
  }

  async restoreOrphanRuntime(tenantId: string, operationId: string, key: string | undefined, actor: AuthenticatedUser, historicalIntent?: string) {
    if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
      throw new BadRequestException("A valid Idempotency-Key is required");
    if (historicalIntent !== undefined && historicalIntent !== "true" && historicalIntent !== "false")
      throw new BadRequestException("Restore-Historical-Runtime-Intent must be true or false");
    const result = await this.repository.requestRollbackReconciliation(tenantId, operationId, key, actor, true, historicalIntent === "true");
    if (!result) throw new NotFoundException("Deployment Operation not found");
    if (result.queued) await this.publish(result.operation, "OrphanRestorationRequested");
    return result.operation;
  }

  async retry(tenantId: string, operationId: string) {
    const operation = await this.get(tenantId, operationId);
    if (
      operation.type === "APP_GROUP_DEPLOY" ||
      operation.type === "APP_GROUP_ROLLBACK" ||
      (operation.type === "SINGLE_APP_RESTART" &&
        (operation.errorCode !== "RestartQueueTimeout" || operation.attempt !== 0)) ||
      (operation.status !== "Failed" &&
        operation.status !== "RollbackFailed")
    ) {
      throw new ConflictException("OperationNotRetryable");
    }

    const retried = await this.repository.retryFailedOperation(
      tenantId,
      operationId,
    );
    if (!retried) {
      throw new ConflictException("OperationNotRetryable");
    }

    await this.repository.appendEvent(operationId, {
      event: "ManualRetryRequested",
      message: "Operation was manually re-queued",
      details: { previousStatus: operation.status },
    });
    await this.publish(retried, "ManualRetryRequested", {
      previousStatus: operation.status,
    });
    return retried;
  }

  async retryPlatform(operationId: string) {
    const operation = await this.getPlatform(operationId);
    if (
      operation.type === "APP_GROUP_DEPLOY" ||
      operation.type === "APP_GROUP_ROLLBACK" ||
      (operation.status !== "Failed" &&
        operation.status !== "RollbackFailed")
    ) {
      throw new ConflictException("OperationNotRetryable");
    }

    const retried =
      await this.repository.retryFailedPlatformOperation(operationId);
    if (!retried) {
      throw new ConflictException("OperationNotRetryable");
    }

    await this.repository.appendEvent(operationId, {
      event: "ManualRetryRequested",
      message: "Platform operation was manually re-queued",
      details: { previousStatus: operation.status },
    });
    await this.publish(retried, "ManualRetryRequested", {
      previousStatus: operation.status,
    });
    return retried;
  }

  private publish(operation: OperationRecord, event: string, details?: unknown) {
    return this.eventBus?.publish({
      operationId: operation.id,
      type: operation.type,
      tenantId: operation.tenantId,
      resourceType: operation.resourceType,
      resourceId: operation.resourceId,
      status: operation.status,
      phase: operation.phase,
      event,
      details,
    });
  }
}
