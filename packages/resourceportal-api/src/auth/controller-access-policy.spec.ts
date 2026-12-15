import "reflect-metadata";
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  RequestMethod,
} from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { AppGroupsController } from "../app-groups/app-groups.controller";
import { AppEntitlementVerificationController } from "../app-consumers/app-entitlement-verification.controller";
import { AuditController } from "../audit/audit.controller";
import { PlatformAuditController } from "../audit/platform-audit.controller";
import { DomainsController } from "../domains/domains.controller";
import { BugReportsController } from "../bug-reports/bug-reports.controller";
import { PlatformBugReportsController } from "../bug-reports/platform-bug-reports.controller";
import { PlatformEmailController } from "../email/platform-email.controller";
import { HealthController } from "../health/health.controller";
import { IdentityProvidersController } from "../identity-providers/identity-providers.controller";
import { PlatformIdentityProvidersController } from "../identity-providers/platform-identity-providers.controller";
import { InternalAuthGuard } from "../internal/internal-auth.guard";
import {
  ObservabilityController,
  ObservabilityDiagnosticsController,
} from "../observability/observability.controller";
import {
  AdminMcpController,
  AdminMcpOAuthMetadataController,
} from "../mcp/admin-mcp.controller";
import { OAuthApplicationsController } from "../oauth-applications/oauth-applications.controller";
import { PlatformOAuthApplicationsController } from "../oauth-applications/platform-oauth-applications.controller";
import { TenantOidcController } from "../tenant-oidc/tenant-oidc.controller";
import { PlatformTenantOidcController } from "../tenant-oidc/platform-tenant-oidc.controller";
import { PlatformOperationsController } from "../operations/platform-operations.controller";
import { PlatformInfrastructureController } from "../platform-infrastructure/platform-infrastructure.controller";
import { RegistriesController } from "../registries/registries.controller";
import { PlatformServiceIdentitiesController } from "../service-identities/platform-service-identities.controller";
import { ServiceIdentitiesController } from "../service-identities/service-identities.controller";
import {
  TenantInvitationsController,
  TenantsController,
} from "../tenants/tenants.controller";
import { UsersController } from "../users/users.controller";
import { VolumesController } from "../volumes/volumes.controller";
import {
  IS_AUTHENTICATED_KEY,
  IS_PUBLIC_KEY,
  REQUIRED_PERMISSIONS_KEY,
} from "./auth.constants";
import { AuthController } from "./auth.controller";
import { PlatformAdminGuard } from "./platform-admin.guard";

const controllers = [
  AppEntitlementVerificationController,
  AppGroupsController,
  BugReportsController,
  PlatformBugReportsController,
  AuditController,
  PlatformAuditController,
  AdminMcpController,
  AdminMcpOAuthMetadataController,
  AuthController,
  DomainsController,
  HealthController,
  IdentityProvidersController,
  ObservabilityController,
  ObservabilityDiagnosticsController,
  OAuthApplicationsController,
  TenantOidcController,
  PlatformTenantOidcController,
  PlatformEmailController,
  PlatformIdentityProvidersController,
  PlatformInfrastructureController,
  PlatformOperationsController,
  PlatformOAuthApplicationsController,
  PlatformServiceIdentitiesController,
  RegistriesController,
  ServiceIdentitiesController,
  TenantInvitationsController,
  TenantsController,
  UsersController,
  VolumesController,
];

type ControllerClass = (typeof controllers)[number];

describe("controller access policy", () => {
  it("requires every route to declare an explicit access model", () => {
    const violations = controllers.flatMap((controller) =>
      getControllerRoutes(controller)
        .filter((route) => !hasExplicitAccessModel(controller, route.handler))
        .map((route) => `${controller.name}.${route.methodName}`),
    );

    expect(violations).toEqual([]);
  });
});

function getControllerRoutes(controller: ControllerClass) {
  const prototype = controller.prototype as Record<string, unknown>;

  return Object.getOwnPropertyNames(prototype)
    .filter((methodName) => methodName !== "constructor")
    .map((methodName) => ({
      handler: prototype[methodName],
      methodName,
    }))
    .filter(
      (route): route is { handler: (...args: unknown[]) => unknown; methodName: string } =>
        typeof route.handler === "function" &&
        Reflect.getMetadata(PATH_METADATA, route.handler) !== undefined &&
        Reflect.getMetadata(METHOD_METADATA, route.handler) !== undefined,
    )
    .map((route) => ({
      ...route,
      httpMethod: RequestMethod[
        Reflect.getMetadata(METHOD_METADATA, route.handler) as RequestMethod
      ],
    }));
}

function hasExplicitAccessModel(
  controller: ControllerClass,
  handler: (...args: unknown[]) => unknown,
) {
  return (
    hasMetadata(IS_PUBLIC_KEY, controller, handler) ||
    hasMetadata(IS_AUTHENTICATED_KEY, controller, handler) ||
    hasRequiredPermissions(controller, handler) ||
    hasInternalGuard(controller, handler) ||
    hasPlatformAdminGuard(controller, handler)
  );
}

function hasMetadata(
  metadataKey: string,
  controller: ControllerClass,
  handler: (...args: unknown[]) => unknown,
) {
  return (
    Reflect.getMetadata(metadataKey, handler) === true ||
    Reflect.getMetadata(metadataKey, controller) === true
  );
}

function hasRequiredPermissions(
  controller: ControllerClass,
  handler: (...args: unknown[]) => unknown,
) {
  const permissions =
    (Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, handler) as
      | string[]
      | undefined) ??
    (Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, controller) as
      | string[]
      | undefined);

  return Array.isArray(permissions) && permissions.length > 0;
}

function hasInternalGuard(
  controller: ControllerClass,
  handler: (...args: unknown[]) => unknown,
) {
  return (
    getGuards(handler).includes(InternalAuthGuard) ||
    getGuards(controller).includes(InternalAuthGuard)
  );
}

function hasPlatformAdminGuard(
  controller: ControllerClass,
  handler: (...args: unknown[]) => unknown,
) {
  return (
    getGuards(handler).includes(PlatformAdminGuard) ||
    getGuards(controller).includes(PlatformAdminGuard)
  );
}

function getGuards(target: object) {
  return (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[] | undefined) ?? [];
}
