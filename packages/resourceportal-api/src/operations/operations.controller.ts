import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import { CurrentUser } from "../auth/current-user.decorator";
import { AuthenticatedUser } from "../auth/types";
import { RequirePermissions } from "../auth/require-permissions.decorator";
import { OperationsService } from "./operations.service";

@Controller("tenants/:tenantId/operations")
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @RequirePermissions("operation.read")
  @Get()
  listOperations(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Query("resourceType") resourceType?: string,
    @Query("resourceId") resourceId?: string,
    @Query("limit") limit?: string,
  ) {
    if (resourceType === undefined && resourceId === undefined && limit === undefined) {
      return this.operations.list(tenantId);
    }
    return this.operations.list(tenantId, { resourceType, resourceId, limit });
  }

  @RequirePermissions("operation.read")
  @Get(":operationId/events")
  listEvents(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Param("operationId", ParseUUIDPipe) operationId: string,
  ) {
    return this.operations.events(tenantId, operationId);
  }

  @RequirePermissions("operation.read")
  @Get(":operationId")
  getOperation(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Param("operationId", ParseUUIDPipe) operationId: string,
  ) {
    return this.operations.get(tenantId, operationId);
  }

  @RequirePermissions("operation.retry", "appgroup.deploy")
  @Post(":operationId/reconcile-rollback")
  @HttpCode(HttpStatus.ACCEPTED)
  reconcileRollback(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Param("operationId", ParseUUIDPipe) operationId: string,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.operations.reconcileRollback(tenantId, operationId, key, actor);
  }

  @RequirePermissions("operation.retry", "appgroup.deploy", "appgroup.runtime.manage")
  @Post(":operationId/restore-orphan-runtime")
  @HttpCode(HttpStatus.ACCEPTED)
  restoreOrphanRuntime(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Param("operationId", ParseUUIDPipe) operationId: string,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentUser() actor: AuthenticatedUser,
    @Headers("restore-historical-runtime-intent") historicalIntent?: string,
  ) {
    return this.operations.restoreOrphanRuntime(tenantId, operationId, key, actor, historicalIntent);
  }

  @RequirePermissions("operation.retry")
  @Post(":operationId/retry")
  @HttpCode(HttpStatus.ACCEPTED)
  retryOperation(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Param("operationId", ParseUUIDPipe) operationId: string,
  ) {
    return this.operations.retry(tenantId, operationId);
  }
}
