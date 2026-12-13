import { TenantDashboard } from "./tenant-dashboard";
import { ApplicationsPage } from "./applications";
import { CreateAppGroupPage } from "./app-group-create";
import { ImportAppGroupPage } from "./app-group-import";
import { AppGroupRoute } from "./app-group/route";
import { TenantBilling } from "./tenant-resources";
import { TenantVolumesPage, TenantVolumeDetailPage, TenantRegistriesPage, TenantRegistryDetailPage, TenantDomainsPage, TenantDomainDetailPage } from "./tenant-storage-pages";
import { TenantAdministrationPage, TenantCredentialsPage } from "./tenant-access-pages";
import { TenantIdentitySsoPage } from "./tenant-identity-sso";
import { TenantOperationsPage, TenantAuditPage } from "./tenant-activity-pages";
import { TenantHelpPage } from "./help";
import { TenantSettingsPage } from "./tenant-settings";
import { TenantNetworkingPage } from "./tenant-networking";
import { Card, EmptyState, LinkButton, PageHeader } from "../components/design-system";
import { tenantHref } from "../router/router";

type TenantPageProps = {
  tenantId: string;
  section: string;
  resourceId?: string;
  segments?: string[];
  userId: string;
};

export function TenantPage({ tenantId, section, resourceId, segments = [], userId }: TenantPageProps) {
  if (section === "overview") return <TenantDashboard tenantId={tenantId} />;
  if (section === "applications") {
    if (segments[0] === "new") return <CreateAppGroupPage tenantId={tenantId} />;
    if (segments[0] === "import") return <ImportAppGroupPage tenantId={tenantId} />;
    return <ApplicationsPage tenantId={tenantId} />;
  }
  if (section === "app-groups") return (segments.length || resourceId) ? <AppGroupRoute tenantId={tenantId} segments={segments.length ? segments : [resourceId!]} /> : <ApplicationsPage tenantId={tenantId} />;
  if (section === "storage-networking" || section === "storage") return <TenantVolumesPage tenantId={tenantId} />;
  if (section === "networking") return <TenantNetworkingPage tenantId={tenantId} section={(segments[0] || "networks") as "networks" | "lan" | "gates" | "vpn" | "topology"} />;
  if (section === "access") return <TenantAdministrationPage tenantId={tenantId} userId={userId} section="overview" />;
  if (section === "activity") {
    const view = segments[0] === "audit" ? "audit" : "operations";
    const operationId = view === "operations" ? segments[1] : undefined;
    return view === "audit"
      ? <TenantAuditPage tenantId={tenantId} />
      : <TenantOperationsPage tenantId={tenantId} operationId={operationId} />;
  }
  if (section === "billing") return <TenantBilling tenantId={tenantId} />;
  if (section === "help") return <TenantHelpPage tenantId={tenantId} />;
  if (section === "settings") return <TenantSettingsPage tenantId={tenantId} section={segments[0]} />;
  if (section === "volumes") return resourceId && resourceId !== "new" ? <TenantVolumeDetailPage tenantId={tenantId} volumeId={resourceId} /> : <TenantVolumesPage tenantId={tenantId} createImmediately={segments[0] === "new" || resourceId === "new"} />;
  if (section === "registries") return resourceId ? <TenantRegistryDetailPage tenantId={tenantId} registryId={resourceId} /> : <TenantRegistriesPage tenantId={tenantId} />;
  if (section === "domains") return resourceId ? <TenantDomainDetailPage tenantId={tenantId} domainId={resourceId} /> : <TenantDomainsPage tenantId={tenantId} />;
  if (section === "administration") return <TenantAdministrationPage tenantId={tenantId} userId={userId} section={segments[0]} />;
  if (section === "credentials") return <TenantCredentialsPage tenantId={tenantId} />;
  if (section === "identity-sso") return <TenantIdentitySsoPage tenantId={tenantId} />;
  if (section === "audit") return <TenantAuditPage tenantId={tenantId} />;
  if (section === "operations") return <TenantOperationsPage tenantId={tenantId} operationId={resourceId} />;
  return <main><PageHeader eyebrow="Tenant" title="Page not found" description={`This tenant has no section named “${section}”. It may have been moved or removed.`} /><Card><EmptyState title="Nothing to show here" description="Choose another section from the navigation to continue." action={<LinkButton href={tenantHref(tenantId, "overview")}>Back to overview</LinkButton>} /></Card></main>;
}