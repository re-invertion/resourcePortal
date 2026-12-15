import { Injectable, Logger } from "@nestjs/common";
import { withDeploymentExecutionSignal } from "../internal/deployment-execution-lease";
import {
  operationCorrelationId,
  structuredLog,
} from "../observability/structured-log";
import { OperationEventBus } from "./operation-event-bus";
import { OperationExecutorRegistry } from "./operation-executor-registry";
import {
  computeRetryDelayMs,
  isRetryableOperationError,
  operationErrorCode,
  operationErrorMessage,
} from "./operation-retry";
import type {
  OperationExecutionResult,
  OperationRecord,
  OperationStatus,
} from "./operation.types";
import { OperationsRepository } from "./operations.repository";

@Injectable()
export class OperationsWorkerService {
  private readonly logger = new Logger(OperationsWorkerService.name);

  constructor(
    private readonly repository: OperationsRepository,
    private readonly registry: OperationExecutorRegistry,
    private readonly eventBus?: OperationEventBus,
  ) {}

  async processNext(workerId: string, leaseSeconds: number) {
    const staleQueuedRestarts = await this.repository.failStaleQueuedRestarts();
    for (const operation of staleQueuedRestarts) {
      const details = { queueAgeMs: Date.now() - operation.createdAt.getTime(), errorCode: operation.errorCode };
      await this.safeAppendEvent(operation.id, {
        level: "Error", event: "RestartQueueTimeout",
        message: "SingleApp restart expired without being claimed by a worker",
        details,
      });
      await this.safePublish(operation, "Failed", "RestartQueueTimeout", details);
      this.logOperation("warn", "worker.restart.queue_timeout", operation, details);
    }
    const exhausted = await this.repository.failExhaustedOperations();
    for (const operation of exhausted) {
      const details = {
        attempt: operation.attempt,
        maxAttempts: operation.maxAttempts,
        errorCode: operation.errorCode,
        errorMessage: operation.errorMessage,
      };
      await this.safeAppendEvent(operation.id, {
        phase: operation.phase,
        level: "Error",
        event: "ExecutionAttemptsExhausted",
        message: "Operation execution attempts were exhausted",
        details,
      });
      await this.safePublish(
        operation,
        "Failed",
        "ExecutionAttemptsExhausted",
        details,
      );
      this.logOperation("warn", "worker.operation.attempts_exhausted", operation, {
        workerId: operation.leaseOwner ?? null,
        attempt: operation.attempt,
        maxAttempts: operation.maxAttempts,
        errorCode: operation.errorCode,
      });
    }

    const operation = await this.repository.claimNext(workerId, leaseSeconds);
    if (!operation) {
      return staleQueuedRestarts[0] ?? exhausted[0] ?? null;
    }

    this.logOperation("log", "worker.operation.started", operation, {
      workerId,
      attempt: operation.attempt,
      maxAttempts: operation.maxAttempts,
    });

    await this.safeAppendEvent(operation.id, {
      phase: operation.phase,
      event: "ExecutionStarted",
      message: `Operation execution started by worker ${workerId}`,
      details: { attempt: operation.attempt, workerId },
    });
    await this.safePublish(operation, operation.status, "ExecutionStarted", {
      attempt: operation.attempt,
      workerId,
    });

    // Deployment claims carry a unique per-attempt lease token, not just a
    // process name that another container or restarted Worker may reuse.
    const executionOwner = operation.leaseOwner;
    if (!executionOwner) throw new Error("Claimed Operation has no lease owner");
    const heartbeatIntervalMs = Math.max(
      1_000,
      Math.floor((leaseSeconds * 1_000) / 3),
    );
    const isDeployment = operation.type === "APP_GROUP_DEPLOY" || operation.type === "APP_GROUP_ROLLBACK";
    const fencedRuntime = isDeployment || /^(APP_GROUP|SINGLE_APP)_(START|STOP|RESTART)$/.test(operation.type);
    const controller = new AbortController();
    let renewing = false;
    const heartbeat = setInterval(() => {
      if (renewing || controller.signal.aborted) return;
      renewing = true;
      void this.repository.heartbeat(operation.id, executionOwner, leaseSeconds)
        .then(renewed => { if (fencedRuntime && !renewed) controller.abort(); })
        .catch(() => { if (fencedRuntime) controller.abort(); })
        .finally(() => { renewing = false; });
    }, heartbeatIntervalMs);

    try {
      let execution: OperationExecutionResult;
      try {
        const executor = this.registry.resolve(operation.type);
        execution = fencedRuntime
          ? await withDeploymentExecutionSignal(controller.signal, () => executor.execute(operation))
          : await executor.execute(operation);
      } catch (error: unknown) {
        if (fencedRuntime && controller.signal.aborted) return null;
        return await this.handleExecutionError(operation, executionOwner, error);
      }

      if (execution.alreadyFinalized) {
        const terminal = await this.repository.getOperationById(operation.id);
        if (!terminal || !["Succeeded", "RolledBack", "Failed", "RollbackFailed"].includes(terminal.status) ||
            terminal.attempt !== operation.attempt) return null;
        const success = terminal.status === "Succeeded" || terminal.status === "RolledBack";
        const protectedRecovery = (terminal.input as Record<string, unknown> | null)?.rollbackReconciliation;
        await this.safePublish(terminal, terminal.status,
          protectedRecovery && success ? "RollbackReconciliationCompleted" : success ? "ExecutionSucceeded" : "ExecutionFailed",
          terminal.result);
        return terminal;
      }

      if (fencedRuntime && controller.signal.aborted) return null;
      // This compare-and-set is the authority boundary. A null result means the
      // lease was lost and another Worker may already own/replay the Operation.
      // Never emit a terminal event from the stale execution in that case.
      const completed = await this.repository.markSucceeded(
        operation.id,
        executionOwner,
        execution.result ?? null,
        execution.resourceId,
        execution.terminalStatus ?? "Succeeded",
      );
      if (!completed) {
        return null;
      }

      await this.safeAppendEvent(operation.id, {
        phase: operation.phase,
        event: "ExecutionSucceeded",
        message: "Operation execution succeeded",
        details: execution.result ?? null,
      });
      await this.safePublish(
        operation,
        execution.terminalStatus ?? "Succeeded",
        "ExecutionSucceeded",
        execution.result ?? null,
        execution.resourceId ?? operation.resourceId,
      );
      this.logOperation("log", "worker.operation.succeeded", operation, {
        workerId,
        status: execution.terminalStatus ?? "Succeeded",
        attempt: operation.attempt,
        resourceId: execution.resourceId ?? operation.resourceId,
      });

      return completed;
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async handleExecutionError(
    operation: OperationRecord,
    workerId: string,
    error: unknown,
  ) {
    const errorCode = operationErrorCode(error);
    const errorMessage = operationErrorMessage(error);
    // A worker that lost either mirror cannot terminalize the other one.
    if (errorCode === "DeploymentLeaseLost" || errorCode === "RollbackReconciliationLeaseLost" || errorCode === "RuntimeLeaseLost")
      return null;
    // A runtime fence or mirrored lease conflict does not execute deployment
    // work. The repository refunds that claim, even on the last budget slot.
    const nonConsumingContention =
      ((operation.type === "APP_GROUP_DEPLOY" || operation.type === "APP_GROUP_ROLLBACK") &&
      operation.resourceType === "AppGroupDeployment" &&
      operation.resourceId === operation.id &&
      (errorCode === "DeploymentRuntimeBusy" || errorCode === "DeploymentLeaseActive" || errorCode === "DeploymentPersistenceContention")) ||
      (/^(APP_GROUP|SINGLE_APP)_(START|STOP|RESTART)$/.test(operation.type) && errorCode === "RuntimeGroupBusy");
    const marker = (operation.input as Record<string, unknown> | null)?.rollbackReconciliation as
      { protocol?: string; requestedAt?: string } | undefined;
    const contentionStart = (marker?.protocol === "inspection-v1" || marker?.protocol === "restore-v1" || marker?.protocol === "restore-v2") && typeof marker.requestedAt === "string"
      ? Date.parse(marker.requestedAt)
      : operation.startedAt?.getTime() ?? operation.createdAt.getTime();
    const withinContentionBudget = Number.isFinite(contentionStart) &&
      Date.now() >= contentionStart && Date.now() - contentionStart < 30 * 60 * 1000;
    const canRetry =
      isRetryableOperationError(error) &&
      (nonConsumingContention ? withinContentionBudget : operation.attempt < operation.maxAttempts);

    if (canRetry) {
      const retryDelayMs = computeRetryDelayMs(operation.attempt);
      const nextAttemptAt = new Date(Date.now() + retryDelayMs);
      const pending = await this.repository.scheduleRetry(
        operation.id,
        workerId,
        nextAttemptAt,
        errorCode,
        errorMessage,
      );
      if (!pending) {
        return null;
      }

      const details = {
        attempt: operation.attempt,
        errorCode,
        errorMessage,
        nextAttemptAt: pending.nextAttemptAt.toISOString(),
      };
      await this.safeAppendEvent(operation.id, {
        phase: operation.phase,
        level: "Warn",
        event: "RetryScheduled",
        message: `Operation retry scheduled for ${details.nextAttemptAt}`,
        details,
      });
      await this.safePublish(operation, pending.status, "RetryScheduled", details);
      this.logOperation("warn", "worker.operation.retry_scheduled", operation, {
        workerId,
        attempt: operation.attempt,
        errorCode,
        errorMessage,
        nextAttemptAt: details.nextAttemptAt,
      });
      return pending;
    }

    const failed = await this.repository.markFailed(
      operation.id,
      workerId,
      errorCode,
      errorMessage,
    );
    if (!failed) {
      return null;
    }

    const details = {
      attempt: operation.attempt,
      errorCode,
      errorMessage,
    };
    await this.safeAppendEvent(operation.id, {
      phase: operation.phase,
      level: "Error",
      event: "ExecutionFailed",
      message: "Operation execution failed",
      details,
    });
    await this.safePublish(operation, "Failed", "ExecutionFailed", details);
    this.logOperation("error", "worker.operation.failed", operation, {
      workerId,
      attempt: operation.attempt,
      errorCode,
      errorMessage,
    });
    return failed;
  }

  private logOperation(
    level: "log" | "warn" | "error",
    event: string,
    operation: OperationRecord,
    fields: Record<string, unknown>,
  ) {
    structuredLog(this.logger, level, "resource-portal-worker", event, {
      operationId: operation.id,
      correlationId: operationCorrelationId(operation.input, operation.id),
      operationType: operation.type,
      tenantId: operation.tenantId,
      resourceType: operation.resourceType,
      resourceId: operation.resourceId,
      ...fields,
    });
  }

  private async safeAppendEvent(
    operationId: string,
    input: Parameters<OperationsRepository["appendEvent"]>[1],
  ) {
    try {
      await this.repository.appendEvent(operationId, input);
    } catch {
      // Operation state is authoritative. Event persistence must never turn a
      // successfully committed side effect into a retry of that side effect.
    }
  }

  private async safePublish(
    operation: OperationRecord,
    status: OperationStatus,
    event: string,
    details?: unknown,
    resourceId = operation.resourceId,
  ) {
    try {
      await this.eventBus?.publish({
        operationId: operation.id,
        type: operation.type,
        tenantId: operation.tenantId,
        resourceType: operation.resourceType,
        resourceId,
        status,
        phase: operation.phase,
        event,
        details,
      });
    } catch {
      // Same rule as persisted events: notifications are observational only.
    }
  }
}
