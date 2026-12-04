import {
  BillingAccount,
  BillingTransaction,
  Quota,
  Role,
  TenantAuthPolicy,
  TenantGroup,
  TenantInvitation,
  TenantMembership,
  UsageRecord,
  User,
} from "@prisma/client";

type MembershipWithRelations = TenantMembership & {
  user: Pick<User, "id" | "email" | "displayName" | "status">;
  roles: Array<{ role: Role }>;
  appGrants?: Array<{ oauthApplicationId: string; enabled: boolean }>;
  nativeAppGrants?: Array<{ clientKey: string; enabled: boolean }>;
  groupMemberships?: Array<{
    group: Pick<TenantGroup, "id" | "name"> & {
      roles: Array<{ role: Role }>;
    };
  }>;
};

export function mapMembership(membership: MembershipWithRelations) {
  return {
    id: membership.id,
    tenantId: membership.tenantId,
    userId: membership.userId,
    status: membership.status,
    user: membership.user,
    roles: membership.roles.map(({ role }) => ({
      id: role.id,
      name: role.name,
      permissions: role.permissions,
    })),
    appGrants: membership.appGrants?.map(g => ({ applicationId: g.oauthApplicationId, enabled: g.enabled })),
    nativeGrants: membership.nativeAppGrants?.map(g => ({ clientKey: g.clientKey, enabled: g.enabled })),
    groups: membership.groupMemberships?.map(({ group }) => ({
      id: group.id,
      name: group.name,
      roles: group.roles.map(({ role }) => ({
        id: role.id,
        name: role.name,
        permissions: role.permissions,
      })),
    })),
    createdBy: membership.createdBy,
    createdAt: membership.createdAt,
  };
}

export function mapTenantAuthPolicy(policy: TenantAuthPolicy) {
  return {
    tenantId: policy.tenantId,
    allowPlatformLogin: policy.allowPlatformLogin,
    allowTenantIdentityProviders: policy.allowTenantIdentityProviders,
    requireTenantIdentityProvider: policy.requireTenantIdentityProvider,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
  };
}

export function mapTenantInvitation(
  invitation: TenantInvitation & { appInvitationGrants?: Array<{ oauthApplicationId: string }> },
) {
  return {
    id: invitation.id,
    tenantId: invitation.tenantId,
    email: invitation.email,
    roleIds: invitation.roleIds,
    nativeApplicationKeys: invitation.nativeApplicationKeys,
    oauthApplicationIds: (invitation.appInvitationGrants ?? []).map((grant) => grant.oauthApplicationId),
    expiresAt: invitation.expiresAt,
    lastSentAt: invitation.lastSentAt,
    createdBy: invitation.createdBy,
    createdAt: invitation.createdAt,
  };
}

export function mapTenantGroup(
  group: TenantGroup & {
    members?: Array<{
      membership: TenantMembership & {
        user: Pick<User, "id" | "email" | "displayName" | "status">;
      };
    }>;
    roles?: Array<{ role: Role }>;
  },
) {
  return {
    id: group.id,
    tenantId: group.tenantId,
    name: group.name,
    description: group.description,
    roles: group.roles?.map(({ role }) => ({
      id: role.id,
      name: role.name,
      permissions: role.permissions,
    })),
    members: group.members?.map(({ membership }) => ({
      id: membership.id,
      userId: membership.userId,
      status: membership.status,
      user: membership.user,
    })),
    createdBy: group.createdBy,
    updatedBy: group.updatedBy,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

export function mapBillingAccount(
  billing: BillingAccount & {
    transactions?: BillingTransaction[];
    usageRecords?: UsageRecord[];
  },
) {
  return {
    id: billing.id,
    tenantId: billing.tenantId,
    balance: billing.balance.toString(),
    currency: billing.currency,
    informationThreshold: billing.informationThreshold.toString(),
    billingState: billing.balance.lte(0)
      ? "BillingSuspended"
      : billing.balance.lte(billing.informationThreshold)
        ? "LowBalance"
        : "Active",
    transactions: billing.transactions?.map(mapBillingTransaction),
    usageRecords: billing.usageRecords?.map(mapUsageRecord),
  };
}

export function mapBillingTransaction(transaction: BillingTransaction) {
  return {
    id: transaction.id,
    billingAccountId: transaction.billingAccountId,
    type: transaction.type,
    amount: transaction.amount.toString(),
    balanceBefore: transaction.balanceBefore.toString(),
    balanceAfter: transaction.balanceAfter.toString(),
    status: transaction.status,
    reference: transaction.reference,
    createdAt: transaction.createdAt,
  };
}

export function mapUsageRecord(usageRecord: UsageRecord) {
  return {
    id: usageRecord.id,
    billingAccountId: usageRecord.billingAccountId,
    tenantId: usageRecord.tenantId,
    resourceType: usageRecord.resourceType,
    resourceId: usageRecord.resourceId,
    periodStart: usageRecord.periodStart,
    periodEnd: usageRecord.periodEnd,
    usage: usageRecord.usage,
    cost: usageRecord.cost.toString(),
  };
}

export function mapQuota(quota: Quota) {
  return {
    id: quota.id,
    tenantId: quota.tenantId,
    cpu: quota.cpu.toString(),
    cpuUnlimited: quota.cpuUnlimited ?? false,
    memoryBytes: quota.memoryBytes.toString(),
    gpu: quota.gpu,
    storageBytes: quota.storageBytes.toString(),
    maxSingleApps: quota.maxSingleApps,
    maxVolumes: quota.maxVolumes,
    createdBy: quota.createdBy,
    updatedBy: quota.updatedBy,
    createdAt: quota.createdAt,
    updatedAt: quota.updatedAt,
  };
}
