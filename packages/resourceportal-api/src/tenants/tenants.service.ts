import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Optional,
  NotFoundException,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { MembershipStatus, Prisma, UserStatus } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AuthenticatedUser } from "../auth/types";
import { NativeLoginModeService } from "../auth/native-login-mode.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantOidcService } from "../tenant-oidc/tenant-oidc.service";
import { TenantOidcAutoRolloutService } from "../tenant-oidc/tenant-oidc-auto-rollout.service";
import { PlatformEmailService } from "../email/platform-email.service";
import { AcceptTenantInvitationDto } from "./dto/accept-tenant-invitation.dto";
import { AddTenantGroupMemberDto } from "./dto/add-tenant-group-member.dto";
import { AssignTenantGroupRoleDto } from "./dto/assign-tenant-group-role.dto";
import { CreateMembershipDto } from "./dto/create-membership.dto";
import { CreateTenantDto } from "./dto/create-tenant.dto";
import { CreateTenantGroupDto } from "./dto/create-tenant-group.dto";
import { CreateTenantInvitationDto } from "./dto/create-tenant-invitation.dto";
import { UpdateMembershipDto } from "./dto/update-membership.dto";
import { UpdateQuotaDto } from "./dto/update-quota.dto";
import { validatedTenantLogo } from "./tenant-logo";
import { UpdateTenantBrandingDto } from "./dto/update-tenant-branding.dto";
import { UpdateTenantAuthPolicyDto } from "./dto/update-tenant-auth-policy.dto";
import { UpdateTenantGroupDto } from "./dto/update-tenant-group.dto";
import { lockTenantQuota } from "./quota-concurrency";
import {
  mapBillingAccount,
  mapBillingTransaction,
  mapMembership,
  mapQuota,
  mapTenantAuthPolicy,
  mapTenantGroup,
  mapTenantInvitation,
  mapUsageRecord,
} from "./tenants.view";

const TENANT_OWNER_ROLE_ID = "tenant-owner";
// Native ownership verification is bounded by the management client's 10s
// timeout. Allow another 10s for lock acquisition and transactional writes,
// without extending the default budget for invitations that need no remote check.
const SSO_INVITATION_TRANSACTION_TIMEOUT_MS = 20_000;

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: PlatformEmailService,
    @Optional() private readonly tenantOidc?: TenantOidcService,
    @Optional() private readonly nativeLoginMode?: NativeLoginModeService,
    @Optional() private readonly oidcAutoRollout?: TenantOidcAutoRolloutService,
  ) {}

  listTenants(userId: string) {
    return this.prisma.tenant.findMany({
      where: {
        memberships: {
          some: {
            userId,
            status: "Active",
            // Membership grants no RP access by itself. A user with only
            // sso-login and application grants cannot enumerate tenants.
            // Evaluate effective RolePermission bindings (not legacy arrays).
            OR: [
              {
                roles: {
                  some: {
                    role: {
                      id: { not: "sso-login" },
                      permissionBindings: {
                        some: { permissionId: { in: ["tenant.read", "*"] } },
                      },
                    },
                  },
                },
              },
              {
                groupMemberships: {
                  some: {
                    group: {
                      roles: {
                        some: {
                          role: {
                            id: { not: "sso-login" },
                            permissionBindings: {
                              some: { permissionId: { in: ["tenant.read", "*"] } },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      },
      orderBy: { createdAt: "desc" },
      include: {
        billing: true,
        authPolicy: true,
        memberships: {
          include: {
            user: {
              select: {
                id: true,
                email: true,
                displayName: true,
                status: true,
              },
            },
            roles: {
              include: { role: true },
            },
          },
        },
      },
    });
  }

  listPlatformTenants() {
    return this.prisma.tenant.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        displayName: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        // Platform-managed hardware entitlement, no tenant-private data.
        quota: { select: { gpu: true } },
      },
    });
  }

  async getTenant(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        billing: true,
        quota: true,
        authPolicy: true,
        memberships: {
          include: {
            user: {
              select: {
                id: true,
                email: true,
                displayName: true,
                status: true,
              },
            },
            roles: {
              include: { role: true },
            },
          },
        },
      },
    });

    if (!tenant) {
      throw new NotFoundException("Tenant not found");
    }

    return {
      ...tenant,
      quota: tenant.quota ? mapQuota(tenant.quota) : null,
    };
  }

  async updateBranding(tenantId: string, dto: UpdateTenantBrandingDto, actor: AuthenticatedUser) {
    const displayName = dto.displayName?.trim();
    if (dto.displayName !== undefined && !displayName) {
      throw new BadRequestException("Tenant display name cannot be empty");
    }
    const logoDataUrl = validatedTenantLogo(dto.logoDataUrl);
    if (displayName === undefined && logoDataUrl === undefined) {
      throw new BadRequestException("No tenant branding changes supplied");
    }
    const tenant = await this.ensureTenantExists(tenantId);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.tenant.update({
        where: { id: tenantId },
        data: {
          ...(displayName !== undefined ? { displayName } : {}),
          ...(logoDataUrl !== undefined ? { logoDataUrl } : {}),
        },
      });
      await tx.auditLogEntry.create({
        data: {
          tenantId, tenantName: tenant.name, actor: actor.id, actorName: actor.displayName,
          action: "tenant.branding.update", resourceType: "Tenant", resourceId: tenantId,
          result: "Success", correlationId: randomUUID(),
          changes: { displayNameChanged: displayName !== undefined, logoChanged: logoDataUrl !== undefined },
        },
      });
      return updated;
    });
  }

  async createTenant(dto: CreateTenantDto, actor: AuthenticatedUser) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // A first-time user may create their initial tenant. Existing users
        // must be an active owner in an existing tenant; SSO-only, Viewer and
        // suspended users cannot mint themselves a fresh Owner role here.
        // Lock the User to serialize with invitation acceptance.
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${actor.id}::uuid FOR UPDATE`);
        const existingCount = await tx.tenantMembership.count({ where: { userId: actor.id } });
        if (existingCount) {
          const owned = await tx.tenantMembership.findFirst({
            where: { userId: actor.id, status: MembershipStatus.Active,
              roles: { some: { roleId: TENANT_OWNER_ROLE_ID } } },
            select: { id: true },
          });
          if (!owned) throw new ForbiddenException("Tenant creation requires an existing Owner grant");
        }
        const tenant = await tx.tenant.create({
          data: {
            name: dto.name,
            displayName: dto.displayName,
            description: dto.description,
            contactEmail: dto.contactEmail.toLowerCase(),
            billing: {
              create: {
                balance: 0,
                currency: "credits",
                informationThreshold: 0,
              },
            },
            authPolicy: {
              create: {
                allowPlatformLogin: true,
                allowTenantIdentityProviders: true,
                requireTenantIdentityProvider: false,
              },
            },
            memberships: {
              create: {
                userId: actor.id,
                createdBy: actor.id,
                roles: {
                  create: {
                    roleId: TENANT_OWNER_ROLE_ID,
                  },
                },
              },
            },
            auditEntries: {
              create: {
                tenantName: dto.name,
                actor: actor.id,
                actorName: actor.displayName,
                action: "tenant.create",
                resourceType: "Tenant",
                result: "Success",
                correlationId: randomUUID(),
                changes: {
                  name: dto.name,
                  displayName: dto.displayName,
                  contactEmail: dto.contactEmail.toLowerCase(),
                },
              },
            },
          },
          include: {
            billing: true,
            authPolicy: true,
            memberships: {
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    displayName: true,
                    status: true,
                  },
                },
                roles: {
                  include: { role: true },
                },
              },
            },
          },
        });

        return tenant;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Tenant name already exists");
      }

      throw error;
    }
  }

  async getAuthPolicy(tenantId: string) {
    await this.ensureTenantExists(tenantId);
    const policy = await this.prisma.tenantAuthPolicy.upsert({
      where: { tenantId },
      create: { tenantId },
      update: {},
    });

    return mapTenantAuthPolicy(policy);
  }

  async updateAuthPolicy(
    tenantId: string,
    dto: UpdateTenantAuthPolicyDto,
    actor: AuthenticatedUser,
  ) {
    if (await this.nativeLoginMode?.isNativeOnly() &&
        (dto.requireTenantIdentityProvider === true || dto.allowPlatformLogin === false ||
         dto.allowTenantIdentityProviders === true)) {
      throw new GoneException("Incoming tenant identity provider policies have been retired");
    }
    const tenant = await this.ensureTenantExists(tenantId);
    const policy = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.tenantAuthPolicy.upsert({
        where: { tenantId },
        create: {
          tenantId,
          allowPlatformLogin: dto.allowPlatformLogin ?? true,
          allowTenantIdentityProviders:
            dto.allowTenantIdentityProviders ?? true,
          requireTenantIdentityProvider:
            dto.requireTenantIdentityProvider ?? false,
        },
        update: dto,
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_auth_policy.update",
          resourceType: "TenantAuthPolicy",
          resourceId: tenantId,
          result: "Success",
          correlationId: randomUUID(),
          changes: { ...dto },
        },
      });

      return updated;
    });

    return mapTenantAuthPolicy(policy);
  }

  async getBilling(tenantId: string) {
    await this.ensureTenantExists(tenantId);
    const billing = await this.prisma.billingAccount.findUnique({
      where: { tenantId },
      include: {
        transactions: {
          orderBy: { createdAt: "desc" },
          take: 20,
        },
        usageRecords: {
          orderBy: { periodEnd: "desc" },
          take: 20,
        },
      },
    });

    if (!billing) {
      throw new NotFoundException("Billing account not found");
    }

    return mapBillingAccount(billing);
  }

  async listBillingTransactions(tenantId: string) {
    const billing = await this.findBillingOrThrow(tenantId);
    const transactions = await this.prisma.billingTransaction.findMany({
      where: { billingAccountId: billing.id },
      orderBy: { createdAt: "desc" },
      take: 200,
    });

    return transactions.map(mapBillingTransaction);
  }

  async listUsageRecords(tenantId: string) {
    const billing = await this.findBillingOrThrow(tenantId);
    const usageRecords = await this.prisma.usageRecord.findMany({
      where: { billingAccountId: billing.id },
      orderBy: { periodEnd: "desc" },
      take: 200,
    });

    return usageRecords.map(mapUsageRecord);
  }

  async getQuota(tenantId: string) {
    await this.ensureTenantExists(tenantId);
    const quota = await this.prisma.quota.findUnique({
      where: { tenantId },
    });

    return quota ? mapQuota(quota) : null;
  }

  async getPlatformQuota(tenantId: string) {
    const quota = await this.getQuota(tenantId);
    if (!quota) {
      return null;
    }

    const apps = await this.prisma.singleApp.findMany({
      where: { pendingDeletion: false, appGroup: { tenantId } },
      select: { cpu: true, desiredReplicas: true },
    });
    const cpuAllocated = apps.reduce(
      (total, app) => total + Number(app.cpu) * app.desiredReplicas,
      0,
    );

    return { ...quota, cpuAllocated: Number(cpuAllocated.toFixed(4)) };
  }

  async updateQuota(
    tenantId: string,
    dto: UpdateQuotaDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const existing = await this.prisma.quota.findUnique({
      where: { tenantId },
    });

    if (!existing) {
      this.assertQuotaCreatePayload(dto);
    }

    const quota = await this.prisma.$transaction(async (tx) => {
      // Serialize quota changes with workload admission so a re-enabled finite
      // limit and a concurrent CPU allocation cannot both commit unnoticed.
      await lockTenantQuota(tx, tenantId);
      // Share global GPU reservation lock: quota cannot shrink below usage.
      if (dto.gpu !== undefined) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(2026, 10427) IS NULL AS "locked"`;
        const [claims, legacyDevices] = await Promise.all([
          tx.gpuAllocation.findMany({
            where: { singleApp: { appGroup: { tenantId } } },
            select: { gpuUuid: true },
          }),
          tx.gpuDevice.findMany({
            where: { allocatedSingleApp: { appGroup: { tenantId } } },
            select: { uuid: true },
          }),
        ]);
        const allocated = new Set([
          ...claims.map((claim) => claim.gpuUuid),
          ...legacyDevices.map((device) => device.uuid),
        ]).size;
        if (dto.gpu < allocated) {
          throw new ConflictException("GpuQuotaBelowActiveAllocations");
        }
      }
      const updated = await tx.quota.upsert({
        where: { tenantId },
        create: {
          tenantId,
          cpu: dto.cpu ?? Number(existing?.cpu ?? 0),
          cpuUnlimited: dto.cpuUnlimited ?? false,
          memoryBytes: BigInt(dto.memoryBytes ?? existing?.memoryBytes ?? 0),
          gpu: dto.gpu ?? existing?.gpu ?? 0,
          storageBytes: BigInt(dto.storageBytes ?? existing?.storageBytes ?? 0),
          maxSingleApps: dto.maxSingleApps ?? existing?.maxSingleApps ?? 0,
          maxVolumes: dto.maxVolumes ?? existing?.maxVolumes ?? 0,
          createdBy: actor.id,
          updatedBy: actor.id,
        },
        update: {
          cpu: dto.cpu,
          // Omitted flag must stay untouched so a partial quota edit cannot
          // race a concurrent platform-admin enforcement toggle.
          cpuUnlimited: dto.cpuUnlimited,
          memoryBytes:
            dto.memoryBytes === undefined ? undefined : BigInt(dto.memoryBytes),
          gpu: dto.gpu,
          storageBytes:
            dto.storageBytes === undefined ? undefined : BigInt(dto.storageBytes),
          maxSingleApps: dto.maxSingleApps,
          maxVolumes: dto.maxVolumes,
          updatedBy: actor.id,
        },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: existing ? "quota.update" : "quota.create",
          resourceType: "Quota",
          resourceId: updated.id,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            previousQuota: existing
              ? {
                  cpu: existing.cpu.toString(),
                  cpuUnlimited: existing.cpuUnlimited ?? false,
                  memoryBytes: existing.memoryBytes.toString(),
                  gpu: existing.gpu,
                  storageBytes: existing.storageBytes.toString(),
                  maxSingleApps: existing.maxSingleApps,
                  maxVolumes: existing.maxVolumes,
                }
              : null,
            quota: mapQuota(updated),
          },
        },
      });

      return updated;
    });

    return mapQuota(quota);
  }

  async listRoles(tenantId: string) {
    await this.ensureTenantExists(tenantId);

    return this.prisma.role.findMany({
      orderBy: { name: "asc" },
    });
  }

  async listMemberships(tenantId: string) {
    await this.ensureTenantExists(tenantId);

    const memberships = await this.prisma.tenantMembership.findMany({
      where: { tenantId },
      orderBy: { createdAt: "asc" },
      include: this.membershipIncludes(),
    });

    return memberships.map(mapMembership);
  }

  async listInvitations(tenantId: string) {
    await this.ensureTenantExists(tenantId);
    const invitations = await this.prisma.tenantInvitation.findMany({
      where: { tenantId },
      orderBy: { createdAt: "desc" },
      include: { appInvitationGrants: { select: { oauthApplicationId: true } } },
    });

    return invitations.map(mapTenantInvitation);
  }

  async createInvitation(
    tenantId: string,
    dto: CreateTenantInvitationDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const roleIds = dto.roleIds ?? [];
    const oauthApplicationIds = dto.oauthApplicationIds ?? [];
    const nativeApplicationKeys = dto.nativeApplicationKeys ?? [];
    if (nativeApplicationKeys.some(key => key !== "web" && key !== "cli") ||
        new Set(nativeApplicationKeys).size !== nativeApplicationKeys.length) {
      throw new BadRequestException("Invalid ResourcePortal client keys");
    }
    if (new Set(oauthApplicationIds).size !== oauthApplicationIds.length) {
      throw new BadRequestException("OAuth application ids must be unique");
    }
    await this.ensureRolesExist(roleIds);
    await this.assertOwnerRoleChangeAllowed(tenantId, actor, roleIds);
    if (oauthApplicationIds.length) {
      const applications = await this.prisma.oAuthApplication.findMany({
        where: { tenantId, id: { in: oauthApplicationIds } },
        select: { id: true },
      });
      if (applications.length !== oauthApplicationIds.length) {
        throw new NotFoundException("OAuth application not found in this tenant");
      }
    }
    const email = normalizeEmail(dto.email);
    const existingMembership = await this.prisma.tenantMembership.findFirst({
      where: {
        tenantId,
        user: { email },
      },
    });

    if (existingMembership?.status === MembershipStatus.Active) {
      throw new ConflictException("AlreadyMember");
    }

    if (existingMembership) {
      throw new ConflictException("MembershipAlreadyExists");
    }

    const token = randomToken();
    try {
      const invitation = await this.prisma.$transaction(async (tx) => {
        const created = await tx.tenantInvitation.create({
          data: {
            tenantId,
            email,
            roleIds,
            nativeApplicationKeys,
            tokenHash: hashToken(token),
            expiresAt: invitationExpiry(),
            lastSentAt: new Date(),
            createdBy: actor.id,
            ...(oauthApplicationIds.length
              ? { appInvitationGrants: {
                // Nested Prisma create automatically supplies the composite
                // invitationId + tenantId FK from its parent. Providing
                // tenantId here is invalid in CreateWithoutInvitationInput.
                create: oauthApplicationIds.map((oauthApplicationId): Prisma.TenantAppInvitationGrantUncheckedCreateWithoutInvitationInput => ({
                  oauthApplicationId,
                })),
              } }
              : {}),
          },
          include: { appInvitationGrants: { select: { oauthApplicationId: true } } },
        });

        await tx.auditLogEntry.create({
          data: {
            tenantId,
            tenantName: tenant.name,
            actor: actor.id,
            actorName: actor.displayName,
            action: "tenant_invitation.create",
            resourceType: "TenantInvitation",
            resourceId: created.id,
            resourceName: email,
            result: "Success",
            correlationId: randomUUID(),
            changes: {
              email,
              roleIds,
              oauthApplicationIds,
              nativeApplicationKeys,
              expiresAt: created.expiresAt,
            },
          },
        });

        return created;
      });

      // The transaction has already committed. Mail/settings failures must
      // not return 500 and hide the durable one-time invitation link.
      let emailDelivery: { attempted: boolean; sent: boolean; reason?: string };
      try {
        emailDelivery = await this.email.sendTenantInvitation({
          recipient: invitation.email,
          tenantName: tenant.name,
          token,
          expiresAt: invitation.expiresAt,
        });
      } catch {
        this.logger.warn("Tenant invitation persisted but email delivery is unavailable");
        emailDelivery = {
          attempted: false,
          sent: false,
          reason: "Email delivery unavailable; share the invitation link manually.",
        };
      }

      return {
        ...mapTenantInvitation(invitation),
        token,
        emailDelivery,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("TenantInvitation already exists");
      }

      // Keep actionable diagnostics without logging email, token, raw SQL
      // values or Prisma exception messages that can contain user input.
      const requestId = randomUUID();
      const errorCode = error instanceof Prisma.PrismaClientKnownRequestError
        ? error.code
        : error instanceof Prisma.PrismaClientValidationError
          ? "PRISMA_VALIDATION"
          : "UNEXPECTED";
      this.logger.error(`Tenant invitation creation failed requestId=${requestId} code=${errorCode}`);
      throw new InternalServerErrorException({
        message: "Invitation could not be saved. Retry or contact support with the request ID.",
        code: "TenantInvitationCreateFailed",
        requestId,
      });
    }
  }

  async resendInvitation(
    tenantId: string,
    invitationId: string,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const existing = await this.findInvitationOrThrow(tenantId, invitationId);
    await this.assertOwnerRoleChangeAllowed(tenantId, actor, existing.roleIds);
    const token = randomToken();

    const invitation = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.tenantInvitation.update({
        where: { id: existing.id },
        data: {
          tokenHash: hashToken(token),
          expiresAt: invitationExpiry(),
          lastSentAt: new Date(),
        },
        include: { appInvitationGrants: { select: { oauthApplicationId: true } } },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_invitation.resend",
          resourceType: "TenantInvitation",
          resourceId: updated.id,
          resourceName: updated.email,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            email: updated.email,
            roleIds: updated.roleIds,
            expiresAt: updated.expiresAt,
          },
        },
      });

      return updated;
    });

    // As in creation, token rotation committed even if SMTP subsequently fails.
    let emailDelivery: { attempted: boolean; sent: boolean; reason?: string };
    try {
      emailDelivery = await this.email.sendTenantInvitation({
        recipient: invitation.email,
        tenantName: tenant.name,
        token,
        expiresAt: invitation.expiresAt,
      });
    } catch {
      this.logger.warn("Tenant invitation resend persisted but email delivery is unavailable");
      emailDelivery = {
        attempted: false,
        sent: false,
        reason: "Email delivery unavailable; share the invitation link manually.",
      };
    }

    return {
      ...mapTenantInvitation(invitation),
      token,
      emailDelivery,
    };
  }

  async deleteInvitation(
    tenantId: string,
    invitationId: string,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const existing = await this.findInvitationOrThrow(tenantId, invitationId);

    await this.prisma.$transaction(async (tx) => {
      await tx.tenantInvitation.delete({
        where: { id: existing.id },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_invitation.cancel",
          resourceType: "TenantInvitation",
          resourceId: existing.id,
          resourceName: existing.email,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            email: existing.email,
            roleIds: existing.roleIds,
          },
        },
      });
    });

    return { deleted: true };
  }

  async getInvitationPreview(token: string) {
    if (token.length < 32) {
      throw new NotFoundException("TenantInvitation not found");
    }

    const invitation = await this.prisma.tenantInvitation.findUnique({
      where: { tokenHash: hashToken(token) },
      include: {
        tenant: {
          select: { id: true, name: true, displayName: true },
        },
        appInvitationGrants: {
          include: { application: { select: { id: true, name: true } } },
        },
      },
    });

    if (!invitation) {
      throw new NotFoundException("TenantInvitation not found");
    }

    const roles = await this.prisma.role.findMany({
      where: { id: { in: invitation.roleIds } },
      select: { id: true, name: true },
    });
    const rolesById = new Map(roles.map((role) => [role.id, role]));

    return {
      tenant: invitation.tenant,
      roles: invitation.roleIds
        .map((roleId) => rolesById.get(roleId))
        .filter((role): role is { id: string; name: string } => Boolean(role)),
      applications: (invitation.appInvitationGrants ?? []).map(({ application }) => application),
      nativeApplicationKeys: invitation.nativeApplicationKeys,
      expiresAt: invitation.expiresAt,
      status: invitation.expiresAt <= new Date() ? "Expired" : "Pending",
    };
  }

  async acceptInvitation(
    dto: AcceptTenantInvitationDto,
    actor: AuthenticatedUser,
  ) {
    if (actor.status !== UserStatus.Active) {
      throw new BadRequestException("Active user is required");
    }

    const invitation = await this.prisma.tenantInvitation.findUnique({
      where: { tokenHash: hashToken(dto.token) },
      include: {
        tenant: { select: { id: true, name: true } },
        appInvitationGrants: { select: { oauthApplicationId: true } },
      },
    });

    if (!invitation) {
      throw new NotFoundException("TenantInvitation not found");
    }

    if (invitation.expiresAt <= new Date()) {
      throw new BadRequestException("TenantInvitationExpired");
    }

    if (normalizeEmail(actor.email) !== invitation.email) {
      throw new ForbiddenException("InvitationEmailMismatch");
    }

    const appIds = (invitation.appInvitationGrants ?? []).map((row) => row.oauthApplicationId);
    const nativeKeys = invitation.nativeApplicationKeys;
    if (nativeKeys.some(key => key !== "web" && key !== "cli")) {
      throw new ForbiddenException("Invalid invitation client keys");
    }
    await this.ensureRolesExist(invitation.roleIds);

    const requiresNativeOwnership = invitation.roleIds.includes("sso-login");
    const membership = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${actor.id}::uuid FOR UPDATE`);
      // The public onboarding callback and the authenticated accept endpoint
      // share this invariant. Verify the persisted immutable subject, never
      // ownership inferred from email or caller-provided identity data.
      if (requiresNativeOwnership) {
        if (!this.tenantOidc) throw new ServiceUnavailableException("SSO invitation verification unavailable");
        const user = await tx.user.findUnique({
          where: { id: actor.id }, select: { status: true, email: true, identities: true },
        });
        if (!user || user.status !== UserStatus.Active || normalizeEmail(user.email) !== invitation.email) {
          throw new ForbiddenException("SSO invitation requires an active verified user");
        }
        await this.tenantOidc.verifyInvitationNativeIdentity(user.identities);
      }
      const existingMembership = await tx.tenantMembership.findUnique({
        where: {
          userId_tenantId: {
            userId: actor.id,
            tenantId: invitation.tenantId,
          },
        },
      });

      if (existingMembership) {
        throw new ConflictException("MembershipAlreadyExists");
      }

      // Do not consume an invite that expired while waiting for the user
      // lock or the bounded upstream ownership verification.
      if (invitation.expiresAt <= new Date()) {
        throw new BadRequestException("TenantInvitationExpired");
      }

      const created = await tx.tenantMembership.create({
        data: {
          tenantId: invitation.tenantId,
          userId: actor.id,
          status: MembershipStatus.Active,
          createdBy: invitation.createdBy,
          roles: {
            create: invitation.roleIds.map((roleId) => ({ roleId })),
          },
        },
        include: this.membershipIncludes(),
      });

      if (appIds.length) {
        await tx.tenantAppClientGrant.createMany({
          data: appIds.map(oauthApplicationId => ({
            membershipId: created.id, tenantId: invitation.tenantId, oauthApplicationId,
            createdBy: invitation.createdBy, updatedBy: invitation.createdBy,
          })),
          skipDuplicates: true,
        });
      }
      if (nativeKeys.length) {
        await tx.tenantNativeAppGrant.createMany({
          data: nativeKeys.map(clientKey => ({
            membershipId: created.id, tenantId: invitation.tenantId, clientKey,
            createdBy: invitation.createdBy, updatedBy: invitation.createdBy,
          })),
          skipDuplicates: true,
        });
      }

      // Atomically invalidate tenant SSO readiness with invitation acceptance;
      // otherwise a crash could persist active membership without its role grant.
      await tx.tenantOidcProvider.updateMany({
        where: { tenantId: invitation.tenantId,
          status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
        data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
      });

      await tx.tenantInvitation.delete({
        where: { id: invitation.id },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId: invitation.tenantId,
          tenantName: invitation.tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_invitation.accept",
          resourceType: "TenantMembership",
          resourceId: created.id,
          resourceName: actor.email,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            invitationId: invitation.id,
            email: invitation.email,
            roleIds: invitation.roleIds,
            oauthApplicationIds: appIds,
            nativeApplicationKeys: nativeKeys,
          },
        },
      });

      return created;
    }, requiresNativeOwnership ? { timeout: SSO_INVITATION_TRANSACTION_TIMEOUT_MS } : undefined);

    // The entitlement has committed, but tenant project membership is a
    // separate upstream operation. Attempt it immediately; do not claim the
    // newly invited member can use SSO until the issuer grant is verified.
    // An interrupted attempt is recoverable from NeedsReconciliation.
    const mapped = mapMembership(membership);
    if (!this.tenantOidc || !invitation.roleIds.includes("sso-login")) {
      return { ...mapped, ssoProvisioning: { status: "not_required" as const } };
    }
    // Do not hold the invitation HTTP request open during a slow issuer call.
    // The committed NeedsReconciliation marker is the durable retry signal.
    // Auto policy must use the guarded rollout worker, not a direct activate()
    // that could bypass federation/cohort safety. The timer retries on failure.
    // Direct activation is authorized only with the explicit "true" policy.
    // In "auto" mode, expediteMemberReadiness is read-only; the separate
    // guarded cohort wake-up is the sole path to activation.
    void this.tenantOidc.expediteMemberReadiness(invitation.tenantId, actor.id)
      .catch(() => this.logger.warn("Tenant SSO explicit provisioning remains pending"));
    if (this.oidcAutoRollout) {
      void this.oidcAutoRollout.reconcilePromptly()
        .catch(() => this.logger.warn("Tenant SSO guarded rollout remains pending"));
    }
    const readiness = await this.tenantOidc.memberReadiness(invitation.tenantId, actor.id);
    return { ...mapped, ssoProvisioning: readiness };
  }

  async listGroups(tenantId: string) {
    await this.ensureTenantExists(tenantId);
    const groups = await this.prisma.tenantGroup.findMany({
      where: { tenantId },
      orderBy: { name: "asc" },
      include: this.groupIncludes(),
    });

    return groups.map(mapTenantGroup);
  }

  async createGroup(
    tenantId: string,
    dto: CreateTenantGroupDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);

    try {
      const group = await this.prisma.$transaction(async (tx) => {
        const created = await tx.tenantGroup.create({
          data: {
            tenantId,
            name: dto.name,
            description: dto.description,
            createdBy: actor.id,
            updatedBy: actor.id,
          },
          include: this.groupIncludes(),
        });

        await tx.auditLogEntry.create({
          data: {
            tenantId,
            tenantName: tenant.name,
            actor: actor.id,
            actorName: actor.displayName,
            action: "tenant_group.create",
            resourceType: "TenantGroup",
            resourceId: created.id,
            resourceName: created.name,
            result: "Success",
            correlationId: randomUUID(),
            changes: { ...dto },
          },
        });

        return created;
      });

      return mapTenantGroup(group);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("TenantGroup name already exists");
      }

      throw error;
    }
  }

  async updateGroup(
    tenantId: string,
    groupId: string,
    dto: UpdateTenantGroupDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    await this.findGroupOrThrow(tenantId, groupId);

    const group = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.tenantGroup.update({
        where: { id: groupId },
        data: {
          ...dto,
          updatedBy: actor.id,
        },
        include: this.groupIncludes(),
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_group.update",
          resourceType: "TenantGroup",
          resourceId: updated.id,
          resourceName: updated.name,
          result: "Success",
          correlationId: randomUUID(),
          changes: { ...dto },
        },
      });

      return updated;
    });

    return mapTenantGroup(group);
  }

  async deleteGroup(
    tenantId: string,
    groupId: string,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const group = await this.findGroupOrThrow(tenantId, groupId);

    await this.prisma.$transaction(async (tx) => {
      await tx.tenantGroup.delete({ where: { id: groupId } });
      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_group.delete",
          resourceType: "TenantGroup",
          resourceId: group.id,
          resourceName: group.name,
          result: "Success",
          correlationId: randomUUID(),
        },
      });
    });

    return { deleted: true };
  }

  async addGroupMember(
    tenantId: string,
    groupId: string,
    dto: AddTenantGroupMemberDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const group = await this.findGroupOrThrow(tenantId, groupId);
    await this.findMembershipOrThrow(tenantId, dto.membershipId);

    try {
      const member = await this.prisma.$transaction(async (tx) => {
        const created = await tx.tenantGroupMember.create({
          data: {
            tenantGroupId: groupId,
            membershipId: dto.membershipId,
          },
          include: {
            membership: {
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    displayName: true,
                    status: true,
                  },
                },
              },
            },
          },
        });

        await tx.auditLogEntry.create({
          data: {
            tenantId,
            tenantName: tenant.name,
            actor: actor.id,
            actorName: actor.displayName,
            action: "tenant_group.member.add",
            resourceType: "TenantGroup",
            resourceId: group.id,
            resourceName: group.name,
            result: "Success",
            correlationId: randomUUID(),
            changes: {
              membershipId: dto.membershipId,
            },
          },
        });

        return created;
      });

      return {
        id: member.id,
        tenantGroupId: member.tenantGroupId,
        membershipId: member.membershipId,
        source: member.source,
        createdAt: member.createdAt,
        membership: {
          id: member.membership.id,
          userId: member.membership.userId,
          status: member.membership.status,
          user: member.membership.user,
        },
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("TenantGroupMember already exists");
      }

      throw error;
    }
  }

  async removeGroupMember(
    tenantId: string,
    groupId: string,
    membershipId: string,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const group = await this.findGroupOrThrow(tenantId, groupId);
    await this.findMembershipOrThrow(tenantId, membershipId);

    await this.prisma.$transaction(async (tx) => {
      await tx.tenantGroupMember.delete({
        where: {
          tenantGroupId_membershipId: {
            tenantGroupId: groupId,
            membershipId,
          },
        },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_group.member.remove",
          resourceType: "TenantGroup",
          resourceId: group.id,
          resourceName: group.name,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            membershipId,
          },
        },
      });
    });

    return { deleted: true };
  }

  async assignGroupRole(
    tenantId: string,
    groupId: string,
    dto: AssignTenantGroupRoleDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const group = await this.findGroupOrThrow(tenantId, groupId);
    await this.ensureRolesExist([dto.roleId]);
    await this.assertOwnerRoleChangeAllowed(tenantId, actor, [dto.roleId]);

    try {
      const role = await this.prisma.$transaction(async (tx) => {
        const created = await tx.tenantGroupRole.create({
          data: {
            tenantGroupId: groupId,
            roleId: dto.roleId,
          },
          include: { role: true },
        });

        await tx.auditLogEntry.create({
          data: {
            tenantId,
            tenantName: tenant.name,
            actor: actor.id,
            actorName: actor.displayName,
            action: "tenant_group.role.assign",
            resourceType: "TenantGroup",
            resourceId: group.id,
            resourceName: group.name,
            result: "Success",
            correlationId: randomUUID(),
            changes: {
              roleId: dto.roleId,
            },
          },
        });

        return created;
      });

      return {
        tenantGroupId: role.tenantGroupId,
        role: {
          id: role.role.id,
          name: role.role.name,
          permissions: role.role.permissions,
        },
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("TenantGroupRole already exists");
      }

      throw error;
    }
  }

  async removeGroupRole(
    tenantId: string,
    groupId: string,
    roleId: string,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const group = await this.findGroupOrThrow(tenantId, groupId);
    await this.assertOwnerRoleChangeAllowed(tenantId, actor, [roleId]);

    await this.prisma.$transaction(async (tx) => {
      await tx.tenantGroupRole.delete({
        where: {
          tenantGroupId_roleId: {
            tenantGroupId: groupId,
            roleId,
          },
        },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "tenant_group.role.remove",
          resourceType: "TenantGroup",
          resourceId: group.id,
          resourceName: group.name,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            roleId,
          },
        },
      });
    });

    return { deleted: true };
  }

  async createMembership(
    tenantId: string,
    dto: CreateMembershipDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    await this.ensureUserExists(dto.userId);
    await this.ensureRolesExist(dto.roleIds);
    await this.assertOwnerRoleChangeAllowed(tenantId, actor, dto.roleIds);

    try {
      const membership = await this.prisma.$transaction(async (tx) => {
        const created = await tx.tenantMembership.create({
          data: {
            tenantId,
            userId: dto.userId,
            status: MembershipStatus.Active,
            createdBy: actor.id,
            roles: {
              create: dto.roleIds.map((roleId) => ({ roleId })),
            },
          },
          include: this.membershipIncludes(),
        });

        // A failure invalidating IdP readiness aborts membership creation.
        await tx.tenantOidcProvider.updateMany({
          where: { tenantId, status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
          data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
        });

        await tx.auditLogEntry.create({
          data: {
            tenantId,
            tenantName: tenant.name,
            actor: actor.id,
            actorName: actor.displayName,
            action: "membership.create",
            resourceType: "TenantMembership",
            resourceId: created.id,
            resourceName: created.user.email,
            result: "Success",
            correlationId: randomUUID(),
            changes: {
              userId: dto.userId,
              roleIds: dto.roleIds,
            },
          },
        });

        return created;
      });

      return mapMembership(membership);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("TenantMembership already exists");
      }

      throw error;
    }
  }

  async updateMembership(
    tenantId: string,
    membershipId: string,
    dto: UpdateMembershipDto,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const existing = await this.findMembershipOrThrow(tenantId, membershipId);
    if (dto.roleIds !== undefined) {
      await this.ensureRolesExist(dto.roleIds);
    }
    if (dto.nativeApplicationKeys?.some(key => key !== "web" && key !== "cli")) {
      throw new BadRequestException("Invalid ResourcePortal client key");
    }

    const membership = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId}::uuid FOR UPDATE`);
      const lockedMembership = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId }, include: this.membershipIncludes(),
      });
      if (!lockedMembership) throw new NotFoundException("TenantMembership not found");
      // Recheck the actor's current effective RBAC while holding the same
      // tenant lock as the mutation. Do not rely on the request guard's
      // earlier authorization snapshot or on legacy Role.permissions arrays.
      const permittedRole = {
        id: { not: "sso-login" },
        permissionBindings: { some: { permissionId: { in: ["membership.update", "*"] } } },
      };
      const liveActor = await tx.tenantMembership.findUnique({
        where: {
          userId_tenantId: { userId: actor.id, tenantId },
          status: MembershipStatus.Active,
          user: { status: UserStatus.Active },
          OR: [
            { roles: { some: { role: permittedRole } } },
            { groupMemberships: { some: { group: { roles: { some: { role: permittedRole } } } } } },
          ],
        },
        select: { roles: { select: { roleId: true } } },
      });
      if (!liveActor) throw new ForbiddenException("Current membership.update permission is required");
      const changesOwner = lockedMembership.roles.some(({ role }) => role.id === TENANT_OWNER_ROLE_ID) ||
        (dto.roleIds?.includes(TENANT_OWNER_ROLE_ID) ?? false);
      if (changesOwner && !liveActor.roles.some(({ roleId }) => roleId === TENANT_OWNER_ROLE_ID)) {
        throw new ForbiddenException("Only an active tenant owner can manage Owner roles");
      }
      // The membership.update permission also permits managing one's own access.
      // Active Owners already hold tenant-wide privileges. Other administrators
      // may revoke/downgrade their own access, but cannot self-assign roles,
      // enable previously disabled RP/OAuth application grants, or reactivate
      // their own membership. Check the row locked by this transaction so a
      // concurrent membership change cannot turn a downgrade into escalation.
      if (lockedMembership.userId === actor.id &&
          !(lockedMembership.status === MembershipStatus.Active &&
            lockedMembership.roles.some(({ role }) => role.id === TENANT_OWNER_ROLE_ID))) {
        const currentRoles = new Set(lockedMembership.roles.map(({ role }) => role.id));
        const currentOAuthGrants = new Set(
          lockedMembership.appGrants.filter((grant) => grant.enabled)
            .map((grant) => grant.oauthApplicationId),
        );
        const currentNativeGrants = new Set(
          lockedMembership.nativeAppGrants.filter((grant) => grant.enabled)
            .map((grant) => grant.clientKey),
        );
        const selfEscalation =
          (dto.status !== undefined && dto.status !== lockedMembership.status &&
            dto.status !== MembershipStatus.Suspended) ||
          (dto.roleIds?.some((roleId) => !currentRoles.has(roleId)) ?? false) ||
          (dto.oauthApplicationIds?.some((id) => !currentOAuthGrants.has(id)) ?? false) ||
          (dto.nativeApplicationKeys?.some((key) => !currentNativeGrants.has(key)) ?? false);
        if (selfEscalation) {
          throw new ForbiddenException(
            "You cannot grant yourself additional roles, application access or reactivate your membership",
          );
        }
      }
      if (dto.status === MembershipStatus.Suspended) {
        await this.tenantOidc?.revokeGrantBeforeMembershipRemoval(tenantId, lockedMembership.userId, tx);
      }
      await this.assertLastOwnerIsPreserved(tenantId, lockedMembership, dto, tx);
      if (dto.oauthApplicationIds !== undefined) {
        const apps = await tx.oAuthApplication.findMany({
          where: { tenantId, id: { in: dto.oauthApplicationIds } }, select: { id: true },
        });
        if (apps.length !== dto.oauthApplicationIds.length) {
          throw new NotFoundException("OAuth application not found in this tenant");
        }
        await tx.tenantAppClientGrant.updateMany({
          where: { membershipId, tenantId, enabled: true,
            oauthApplicationId: { notIn: dto.oauthApplicationIds } },
          data: { enabled: false, updatedBy: actor.id },
        });
        for (const applicationId of dto.oauthApplicationIds) {
          await tx.tenantAppClientGrant.upsert({
            where: { membershipId_oauthApplicationId: { membershipId, oauthApplicationId: applicationId } },
            create: { membershipId, tenantId, oauthApplicationId: applicationId,
              createdBy: actor.id, updatedBy: actor.id },
            update: { enabled: true, updatedBy: actor.id },
          });
        }
      }
      if (dto.nativeApplicationKeys !== undefined) {
        await tx.tenantNativeAppGrant.updateMany({
          where: { membershipId, tenantId, enabled: true,
            clientKey: { notIn: dto.nativeApplicationKeys } },
          data: { enabled: false, updatedBy: actor.id },
        });
        for (const clientKey of dto.nativeApplicationKeys) {
          await tx.tenantNativeAppGrant.upsert({
            where: { membershipId_clientKey: { membershipId, clientKey } },
            create: { membershipId, tenantId, clientKey,
              createdBy: actor.id, updatedBy: actor.id },
            update: { enabled: true, updatedBy: actor.id },
          });
        }
      }
      if (dto.roleIds !== undefined) {
        await tx.membershipRole.deleteMany({
          where: { membershipId },
        });

        await tx.membershipRole.createMany({
          data: dto.roleIds.map((roleId) => ({ membershipId, roleId })),
        });
      }

      const updated = await tx.tenantMembership.update({
        where: { id: membershipId },
        data: {
          status: dto.status,
        },
        include: this.membershipIncludes(),
      });

      // A failed IdP invalidation must abort the membership and audit commit.
      // Previously markStale() ran post-commit and left ungranted members Active.
      await tx.tenantOidcProvider.updateMany({
        where: { tenantId, status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
        data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "membership.update",
          resourceType: "TenantMembership",
          resourceId: updated.id,
          resourceName: updated.user.email,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            previousStatus: existing.status,
            status: dto.status,
            previousRoleIds: existing.roles.map(({ role }) => role.id),
            roleIds: dto.roleIds,
            oauthApplicationIds: dto.oauthApplicationIds,
            nativeApplicationKeys: dto.nativeApplicationKeys,
          },
        },
      });

      return updated;
    });

    return mapMembership(membership);
  }

  async deleteMembership(
    tenantId: string,
    membershipId: string,
    actor: AuthenticatedUser,
  ) {
    const tenant = await this.ensureTenantExists(tenantId);
    const existing = await this.findMembershipOrThrow(tenantId, membershipId);

    await this.assertOwnerRoleChangeAllowed(
      tenantId,
      actor,
      existing.roles.map(({ role }) => role.id),
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId}::uuid FOR UPDATE`);
      const lockedMembership = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId }, include: this.membershipIncludes(),
      });
      if (!lockedMembership) throw new NotFoundException("TenantMembership not found");
      await this.tenantOidc?.revokeGrantBeforeMembershipRemoval(tenantId, lockedMembership.userId, tx);
      await this.assertLastOwnerIsPreserved(tenantId, lockedMembership, {
        status: MembershipStatus.Suspended, roleIds: [],
      }, tx);
      await tx.tenantMembership.delete({
        where: { id: membershipId },
      });

      // A failed IdP invalidation must abort the membership and audit commit.
      // Previously markStale() ran post-commit and left ungranted members Active.
      await tx.tenantOidcProvider.updateMany({
        where: { tenantId, status: { notIn: ["Disabling", "Disabled", "Deleted"] } },
        data: { enabled: false, status: "NeedsReconciliation", grantsReconciledAt: null },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          tenantName: tenant.name,
          actor: actor.id,
          actorName: actor.displayName,
          action: "membership.delete",
          resourceType: "TenantMembership",
          resourceId: membershipId,
          resourceName: existing.user.email,
          result: "Success",
          correlationId: randomUUID(),
          changes: {
            userId: existing.userId,
            roleIds: existing.roles.map(({ role }) => role.id),
          },
        },
      });
    });

    return { deleted: true };
  }

  private async ensureTenantExists(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true },
    });

    if (!tenant) {
      throw new NotFoundException("Tenant not found");
    }

    return tenant;
  }

  private async ensureUserExists(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new NotFoundException("User not found");
    }
  }

  private async findBillingOrThrow(tenantId: string) {
    await this.ensureTenantExists(tenantId);
    const billing = await this.prisma.billingAccount.findUnique({
      where: { tenantId },
      select: { id: true },
    });

    if (!billing) {
      throw new NotFoundException("Billing account not found");
    }

    return billing;
  }

  private assertQuotaCreatePayload(dto: UpdateQuotaDto) {
    const missing = [
      ["cpu", dto.cpu],
      ["memoryBytes", dto.memoryBytes],
      ["gpu", dto.gpu],
      ["storageBytes", dto.storageBytes],
      ["maxSingleApps", dto.maxSingleApps],
      ["maxVolumes", dto.maxVolumes],
    ]
      .filter(([, value]) => value === undefined)
      .map(([field]) => field);

    if (missing.length > 0) {
      throw new BadRequestException({
        message: "Quota does not exist; all quota fields are required",
        missing,
      });
    }
  }

  // The tenant-admin permission set must never grant the wildcard Owner role,
  // including indirectly via group roles or invitation links.
  private async assertOwnerRoleChangeAllowed(
    tenantId: string,
    actor: AuthenticatedUser,
    roleIds: string[],
  ) {
    if (!roleIds.includes(TENANT_OWNER_ROLE_ID)) return;
    const membership = await this.prisma.tenantMembership.findUnique({
      where: { userId_tenantId: { userId: actor.id, tenantId } },
      select: {
        status: true,
        roles: { select: { roleId: true } },
      },
    });
    if (
      membership?.status !== MembershipStatus.Active ||
      !membership.roles.some((role) => role.roleId === TENANT_OWNER_ROLE_ID)
    ) {
      throw new ForbiddenException("Only an active tenant owner can manage Owner roles");
    }
  }

  private async ensureRolesExist(roleIds: string[]) {
    if (new Set(roleIds).size !== roleIds.length) {
      throw new BadRequestException("Role ids must be unique");
    }

    const roles = await this.prisma.role.findMany({
      where: { id: { in: roleIds } },
      select: { id: true },
    });
    const foundRoleIds = new Set(roles.map((role) => role.id));
    const missingRoleIds = roleIds.filter((roleId) => !foundRoleIds.has(roleId));

    if (missingRoleIds.length > 0) {
      throw new NotFoundException({
        message: "Role not found",
        roleIds: missingRoleIds,
      });
    }
  }

  private async findMembershipOrThrow(tenantId: string, membershipId: string) {
    const membership = await this.prisma.tenantMembership.findFirst({
      where: { id: membershipId, tenantId },
      include: this.membershipIncludes(),
    });

    if (!membership) {
      throw new NotFoundException("TenantMembership not found");
    }

    return membership;
  }

  private async findInvitationOrThrow(tenantId: string, invitationId: string) {
    const invitation = await this.prisma.tenantInvitation.findFirst({
      where: { id: invitationId, tenantId },
    });

    if (!invitation) {
      throw new NotFoundException("TenantInvitation not found");
    }

    return invitation;
  }

  private async findGroupOrThrow(tenantId: string, groupId: string) {
    const group = await this.prisma.tenantGroup.findFirst({
      where: { id: groupId, tenantId },
      include: this.groupIncludes(),
    });

    if (!group) {
      throw new NotFoundException("TenantGroup not found");
    }

    return group;
  }

  private async assertLastOwnerIsPreserved(
    tenantId: string,
    membership: Awaited<ReturnType<TenantsService["findMembershipOrThrow"]>>,
    dto: Pick<UpdateMembershipDto, "roleIds" | "status">,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const currentlyOwner = membership.roles.some(
      ({ role }) => role.id === TENANT_OWNER_ROLE_ID,
    );

    if (!currentlyOwner) {
      return;
    }

    const nextOwner =
      dto.roleIds === undefined
        ? currentlyOwner
        : dto.roleIds.includes(TENANT_OWNER_ROLE_ID);
    const nextActive =
      dto.status === undefined
        ? membership.status === MembershipStatus.Active
        : dto.status === MembershipStatus.Active;

    if (nextOwner && nextActive) {
      return;
    }

    const otherOwnerCount = await client.tenantMembership.count({
      where: {
        tenantId,
        id: { not: membership.id },
        status: MembershipStatus.Active,
        roles: {
          some: {
            roleId: TENANT_OWNER_ROLE_ID,
          },
        },
      },
    });

    if (otherOwnerCount === 0) {
      throw new ConflictException("TenantLastOwner");
    }
  }

  private membershipIncludes() {
    return {
      user: {
        select: {
          id: true,
          email: true,
          displayName: true,
          status: true,
        },
      },
      roles: {
        include: { role: true },
        orderBy: { roleId: "asc" as const },
      },
      groupMemberships: {
        include: {
          group: {
            include: {
              roles: {
                include: { role: true },
                orderBy: { roleId: "asc" as const },
              },
            },
          },
        },
        orderBy: { tenantGroupId: "asc" as const },
      },
      appGrants: { select: { oauthApplicationId: true, enabled: true } },
      nativeAppGrants: { select: { clientKey: true, enabled: true } },
    };
  }

  private groupIncludes() {
    return {
      members: {
        include: {
          membership: {
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  displayName: true,
                  status: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "asc" as const },
      },
      roles: {
        include: { role: true },
        orderBy: { roleId: "asc" as const },
      },
    };
  }
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function randomToken() {
  return randomBytes(32).toString("base64url");
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function invitationExpiry() {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);
  return expiresAt;
}