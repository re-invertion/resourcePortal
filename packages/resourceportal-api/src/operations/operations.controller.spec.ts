import "reflect-metadata";
import { ExecutionContext } from "@nestjs/common";
import { APP_GUARD, Reflector } from "@nestjs/core";
import { FastifyAdapter, NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { UserStatus } from "@prisma/client";
import type { FastifyRequest } from "fastify";
import { PermissionsGuard } from "../auth/permissions.guard";
import { OperationsController } from "./operations.controller";
import { OperationsService } from "./operations.service";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const implementationUrl = new URL("./operations.controller.ts", import.meta.url);
const modulePath = `./${["operations"].join("-")}.controller`;

describe("Stage 16 OperationsController", () => {
  it("exposes tenant-scoped list, events and manual retry", async () => {
    expect(existsSync(fileURLToPath(implementationUrl))).toBe(true);
    const imported = (await import(modulePath)) as unknown as {
      OperationsController: new (service: unknown) => {
        listOperations: (tenantId: string) => Promise<unknown>;
        listEvents: (tenantId: string, operationId: string) => Promise<unknown>;
        retryOperation: (tenantId: string, operationId: string) => Promise<unknown>;
      };
    };
    const list = vi.fn().mockResolvedValue([]);
    const events = vi.fn().mockResolvedValue([]);
    const retry = vi.fn().mockResolvedValue({ id: "op-1", status: "Pending" });
    const controller = new imported.OperationsController({ list, events, retry });

    await controller.listOperations("tenant-1");
    await controller.listEvents("tenant-1", "op-1");
    await controller.retryOperation("tenant-1", "op-1");

    expect(list).toHaveBeenCalledWith("tenant-1");
    expect(events).toHaveBeenCalledWith("tenant-1", "op-1");
    expect(retry).toHaveBeenCalledWith("tenant-1", "op-1");
  });
});

describe("#539 reconciliation HTTP permission boundary", () => {
  it("requires both tenant permissions and forwards authenticated actor and explicit key", async () => {
    const actor = { id: "11111111-1111-4111-8111-111111111111", displayName: "Operator", email: "fixture@example.test", status: UserStatus.Active };
    const tenantId = "22222222-2222-4222-8222-222222222222";
    const operationId = "33333333-3333-4333-8333-333333333333";
    let permissions: string[] = [];
    const reconcile = vi.fn().mockResolvedValue({ status: "Pending" });
    const restore = vi.fn().mockResolvedValue({ status: "RollingBack" });
    // Vitest does not emit constructor metadata; production Nest compilation does.
    Reflect.defineMetadata("design:paramtypes", [OperationsService], OperationsController);
    const moduleRef = await Test.createTestingModule({
      controllers: [OperationsController],
      providers: [
        { provide: OperationsService, useValue: { reconcileRollback: reconcile, restoreOrphanRuntime: restore } },
        { provide: APP_GUARD, useValue: { canActivate: (context: ExecutionContext) => {
          const request = context.switchToHttp().getRequest<FastifyRequest>();
          request.user = actor;
          request.tenantContext = { tenantId, permissions };
          return true;
        } } },
        { provide: APP_GUARD, useValue: new PermissionsGuard(new Reflector()) },
      ],
    }).compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    try {
      await app.init();
      const request = { method: "POST" as const, url: `/tenants/${tenantId}/operations/${operationId}/reconcile-rollback`, headers: { "idempotency-key": "test-key" } };
      for (const granted of [[], ["operation.retry"], ["appgroup.deploy"]]) {
        permissions = granted;
        expect((await app.inject(request)).statusCode).toBe(403);
      }
      expect(reconcile).not.toHaveBeenCalled();
      permissions = ["operation.retry", "appgroup.deploy"];
      expect((await app.inject(request)).statusCode).toBe(202);
      expect(reconcile).toHaveBeenCalledExactlyOnceWith(tenantId, operationId, "test-key", actor);
      const restoreRequest = { ...request, url: `/tenants/${tenantId}/operations/${operationId}/restore-orphan-runtime` };
      expect((await app.inject(restoreRequest)).statusCode).toBe(403);
      for (const granted of [["operation.retry", "appgroup.runtime.manage"], ["appgroup.deploy", "appgroup.runtime.manage"]]) {
        permissions = granted;
        expect((await app.inject(restoreRequest)).statusCode).toBe(403);
      }
      expect(restore).not.toHaveBeenCalled();
      permissions = ["operation.retry", "appgroup.deploy", "appgroup.runtime.manage"];
      expect((await app.inject(restoreRequest)).statusCode).toBe(202);
      expect(restore).toHaveBeenCalledExactlyOnceWith(tenantId, operationId, "test-key", actor, undefined);
      expect((await app.inject({ ...restoreRequest, headers: { ...restoreRequest.headers, "restore-historical-runtime-intent": "true" } })).statusCode).toBe(202);
      expect(restore).toHaveBeenLastCalledWith(tenantId, operationId, "test-key", actor, "true");
    } finally { await app.close(); }
  });
});
