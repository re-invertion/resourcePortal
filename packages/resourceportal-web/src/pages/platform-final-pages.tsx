import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { apiRequest } from "../api/client";
import {
  Button,
  Callout,
  Card,
  DataTable,
  DetailList,
  Dialog,
  EmptyState,
  Field,
  GridIcon,
  KeyIcon,
  LockIcon,
  MetricCard,
  NetworkIcon,
  NumberInput,
  PageHeader,
  SearchField,
  Select,
  ServerIcon,
  SettingsIcon,
  StatusBadge,
  Textarea,
  TextInput,
  Toggle,
  UsersIcon,
  statusTone,
} from "../components/design-system";
import { buildQuotaMutation } from "./quota-payload";
import { asRecord, formatBytes, formatDate, idOf, items, numberOf, text, useApi } from "../hooks/use-api";
import { toast } from "../components/toast";

type Row = Record<string, unknown>;

function titleCase(value: unknown) {
  return text(value, "Unknown").replaceAll("_", " ").replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function bool(value: unknown) { return value === true || value === "true"; }
function valueOf(row: Row, ...keys: string[]) { for (const key of keys) if (row[key] !== undefined && row[key] !== null && row[key] !== "") return row[key]; return undefined; }
function readableError(error: unknown) { return error instanceof Error ? error.message : "The request could not be completed."; }
function scalarPairs(row: Row, allow: string[]) { return allow.filter((key) => row[key] !== undefined && row[key] !== null && typeof row[key] !== "object").map((key) => ({ label: titleCase(key), value: text(row[key]) })); }

function SectionTitle({ eyebrow, title, description, action }: { eyebrow?: string; title: string; description?: string; action?: ReactNode }) {
  return <div className="flex flex-col justify-between gap-3 border-b border-[#E1E7F0] px-5 py-4 sm:flex-row sm:items-center"><div>{eyebrow ? <p className="text-[11px] font-semibold uppercase tracking-[.06em] text-[#1769E0]">{eyebrow}</p> : null}<h2 className="mt-0.5 text-lg font-semibold text-[#172033]">{title}</h2>{description ? <p className="mt-1 text-xs text-[#718096]">{description}</p> : null}</div>{action}</div>;
}

function rollbackExplanation(reason: unknown) {
  switch (reason) {
    case "available": return "The release manifest authorizes a rollback for this source version. Restoration still depends on successful rollout health checks.";
    case "policy-disallows-rollback": return "This release contains changes that were not proven safe for automatic rollback. A manual recovery plan is required.";
    case "source-version-not-verified": return "Rollback compatibility has not been verified from the currently installed version.";
    case "tested-evidence-missing": return "The release claims a tested rollback but does not provide valid integration evidence.";
    case "manifest-missing": return "This release has no manifest. Automatic rollback cannot be determined.";
    case "manifest-unavailable": return "The release manifest could not be loaded. Retry before starting the update.";
    case "manifest-invalid": return "Release manifest rollback metadata is invalid or inconsistent.";
    case "release-feed-unavailable": return "Release information is unavailable; automatic rollback cannot be assessed.";
    default: return "Automatic rollback is not verified for this update.";
  }
}
function LoadingCard({ label }: { label: string }) { return <Card className="p-5 text-sm text-[#5B6678]">Loading {label}…</Card>; }
function ErrorCard({ label, error, retry }: { label: string; error: unknown; retry?: () => void }) { return <Callout tone="danger" title={`${label} unavailable`} action={retry ? <Button size="sm" onClick={retry}>Retry</Button> : undefined}>{readableError(error)}</Callout>; }

export function PlatformOverviewPage() {
  const health = useApi<Row>("/api/health");
  const tenants = useApi<unknown>("/api/platform/tenants", []);
  const swarm = useApi<Row>("/api/platform/swarm-cluster");
  const backends = useApi<unknown>("/api/platform/storage-backends", []);
  const idps = useApi<unknown>("/api/platform/identity-providers", []);
  const prices = useApi<unknown>("/api/platform/billing/price-lists", []);
  const maintenance = useApi<Row>("/api/platform/maintenance");
  const tenantRows = items<Row>(tenants.data);
  const backendRows = items<Row>(backends.data);
  const idpRows = items<Row>(idps.data);
  const priceRows = items<Row>(prices.data);
  const swarmRow = asRecord(swarm.data);
  const swarmState = text(valueOf(swarmRow, "health", "status"), "Unknown");
  const nodeCount = numberOf(valueOf(swarmRow, "nodeCount", "nodes"), 0);
  const unhealthyBackends = backendRows.filter((row) => !["ready", "healthy"].includes(text(valueOf(row, "status", "health"), "unknown").toLowerCase()));
  const dependencies = asRecord(health.data?.dependencies);
  const apiState = health.error ? "Unavailable" : titleCase(health.data?.status);
  const postgresState = health.error ? "Unavailable" : titleCase(dependencies.postgres);
  const storageState = backends.error ? "Unavailable" : backends.loading ? "Checking" : unhealthyBackends.length ? "Attention" : "Healthy";

  const adminRows = [
    { label: "Maintenance", detail: maintenance.loading ? "Checking" : maintenance.error ? "Unavailable" : maintenance.data?.enabled ? "Enabled" : "Disabled", href: "/platform/maintenance", tone: maintenance.error ? "danger" : maintenance.data?.enabled ? "warning" : "success" },
    { label: "Identity providers", detail: idps.loading ? "Loading" : idps.error ? "Unavailable" : `${idpRows.length} configured`, href: "/platform/identity-providers", tone: idps.error ? "danger" : "neutral" },
    { label: "Price lists", detail: prices.loading ? "Loading" : prices.error ? "Unavailable" : `${priceRows.length} configured`, href: "/platform/billing", tone: prices.error ? "danger" : priceRows.length ? "success" : "warning" },
    { label: "Storage alerts", detail: backends.loading ? "Loading" : backends.error ? "Unavailable" : unhealthyBackends.length ? `${unhealthyBackends.length} active` : "None", href: "/platform/infrastructure", tone: backends.error ? "danger" : unhealthyBackends.length ? "warning" : "success" },
  ] as const;

  return <main>
    <PageHeader eyebrow="Platform" title="Platform overview" description="System-wide health and administration across ResourcePortal infrastructure." />
    <section aria-label="Platform summary" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricCard label="Tenants" value={String(tenantRows.length)} icon={<UsersIcon />} loading={tenants.loading} error={tenants.error} detail="Platform inventory" />
      <MetricCard label="Swarm nodes" value={String(nodeCount)} icon={<ServerIcon />} loading={swarm.loading} error={swarm.error} tone={statusTone(swarmState)} detail={swarmState} />
      <MetricCard label="Storage backends" value={String(backendRows.length)} icon={<NetworkIcon />} loading={backends.loading} error={backends.error} tone={unhealthyBackends.length ? "warning" : "success"} detail={unhealthyBackends.length ? `${unhealthyBackends.length} need attention` : "No known storage alerts"} />
      <MetricCard label="Identity providers" value={String(idpRows.length)} icon={<KeyIcon />} loading={idps.loading} error={idps.error} detail={`${idpRows.filter((row) => bool(row.enabled)).length} enabled`} />
    </section>
    <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(320px,.85fr)]">
      <Card className="overflow-hidden">
        <SectionTitle title="Platform health" description="Live status from platform-scoped health and infrastructure APIs." />
        <div className="p-5"><DetailList columns={1} items={[
          { label: "API", value: <StatusBadge tone={statusTone(apiState)}>{apiState}</StatusBadge> },
          { label: "PostgreSQL", value: <StatusBadge tone={statusTone(postgresState)}>{postgresState}</StatusBadge> },
          { label: "Docker Swarm", value: <StatusBadge tone={statusTone(swarmState)}>{swarm.loading ? "Checking" : swarm.error ? "Unavailable" : swarmState}</StatusBadge> },
          { label: "Storage", value: <StatusBadge tone={storageState === "Healthy" ? "success" : storageState === "Attention" ? "warning" : storageState === "Unavailable" ? "danger" : "info"}>{storageState}</StatusBadge> },
        ]} /></div>
      </Card>
      <Card className="overflow-hidden">
        <SectionTitle title="Administration" description="Open the platform controls represented by current APIs." />
        <div className="divide-y divide-[#E1E7F0] px-5">
          {adminRows.map((row) => <a key={row.label} href={row.href} className="flex items-center justify-between gap-4 py-4 text-[13px] hover:text-[#0F56A7]"><span className="font-medium text-[#172033]">{row.label}</span><span className="flex items-center gap-2"><StatusBadge tone={row.tone}>{row.detail}</StatusBadge><span aria-hidden="true" className="text-[#718096]">›</span></span></a>)}
        </div>
      </Card>
    </div>
  </main>;
}

const GiB = 1024 ** 3;

type QuotaForm = {
  cpu: string;
  cpuUnlimited: boolean;
  memoryGiB: string;
  gpu: string;
  storageGiB: string;
  maxSingleApps: string;
  maxVolumes: string;
};

const emptyQuotaForm = (): QuotaForm => ({
  cpu: "", cpuUnlimited: false, memoryGiB: "", gpu: "",
  storageGiB: "", maxSingleApps: "", maxVolumes: "",
});

function quotaFormFrom(quota: Row): QuotaForm {
  return {
    cpu: text(quota.cpu, ""),
    cpuUnlimited: bool(quota.cpuUnlimited),
    memoryGiB: String(Number(quota.memoryBytes) / GiB),
    gpu: text(quota.gpu, "0"),
    storageGiB: String(Number(quota.storageBytes) / GiB),
    maxSingleApps: text(quota.maxSingleApps, "0"),
    maxVolumes: text(quota.maxVolumes, "0"),
  };
}

function PlatformTenantQuotaEditor({ tenants, onSaved }: { tenants: Row[]; onSaved: () => Promise<unknown> }) {
  const [tenantId, setTenantId] = useState("");
  const quota = useApi<Row | null>(tenantId ? `/api/platform/tenants/${encodeURIComponent(tenantId)}/quota` : undefined);
  const [form, setForm] = useState<QuotaForm | undefined>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!tenantId) {
      setForm(undefined);
      return;
    }
    setForm(quota.data ? quotaFormFrom(quota.data) : emptyQuotaForm());
  }, [quota.data, tenantId]);

  function update<K extends keyof QuotaForm>(key: K, value: QuotaForm[K]) {
    setForm((current) => current ? { ...current, [key]: value } : current);
  }

  async function save() {
    if (!tenantId || !form) return;
    if (quota.data === null && Object.values(form).some((value) =>
      typeof value === "string" && value.trim() === "")) {
      setError("Set all initial limits before creating the tenant quota.");
      return;
    }
    const values = {
      cpu: Number(form.cpu),
      memoryBytes: Math.round(Number(form.memoryGiB) * GiB),
      gpu: Number(form.gpu),
      storageBytes: Math.round(Number(form.storageGiB) * GiB),
      maxSingleApps: Number(form.maxSingleApps),
      maxVolumes: Number(form.maxVolumes),
    };
    const finite = Object.values(values).every((value) => Number.isFinite(value) && value >= 0)
      && [values.gpu, values.maxSingleApps, values.maxVolumes].every(Number.isInteger);
    if (!finite) {
      setError("Enter non-negative limits. GPU, application and volume limits must be whole numbers.");
      return;
    }
    setWorking(true);
    setError(undefined);
    try {
      await apiRequest(`/api/platform/tenants/${tenantId}/quota`, {
        method: "PATCH",
        body: buildQuotaMutation(quota.data, { ...values, cpuUnlimited: form.cpuUnlimited }),
      });
      toast.success(form.cpuUnlimited ? "Tenant CPU quota enforcement disabled." : "Tenant quota updated.");
      await quota.reload();
      await onSaved();
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setWorking(false);
    }
  }

  const allocated = numberOf(quota.data?.cpuAllocated, 0);
  const finiteLimit = Number(form?.cpu);
  const overLimit = form && !form.cpuUnlimited && Number.isFinite(finiteLimit) && allocated > finiteLimit;

  return <Card className="mt-6 p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="font-semibold">Tenant resource quota</h2>
        <p className="mt-1 text-sm text-[#5B6678]">Choose a tenant to edit its quota. Unlimited CPU disables only the aggregate tenant CPU allocation limit; memory, GPU, storage, application and volume limits plus per-workload CPU limits still apply.</p>
      </div>
    </div>
    <div className="mt-4 max-w-xl">
      <Field label="Tenant">
        <Select aria-label="Quota tenant" value={tenantId} onChange={(event) => { setTenantId(event.target.value); setError(undefined); }}>
          <option value="">Select a tenant</option>
          {tenants.map((tenant) => {
            const id = idOf(tenant);
            const name = text(valueOf(tenant, "displayName", "name"), id || "Unnamed tenant");
            return <option key={id} value={id}>{`${name} (${id.slice(0, 8)})`}</option>;
          })}
        </Select>
      </Field>
    </div>
    {tenantId && quota.loading ? <p className="mt-4 text-sm text-[#718096]">Loading quota…</p> : null}
    {tenantId && quota.error ? <div className="mt-4"><ErrorCard label="Tenant quota" error={quota.error} retry={quota.reload} /></div> : null}
    {form && quota.data !== undefined && !quota.error ? <div className="mt-5 space-y-4">
      {quota.data === null ? <Callout tone="info" title="No quota configured">Set all initial limits. CPU enforcement is enabled unless you explicitly choose Unlimited CPU.</Callout> : null}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <Field label="CPU limit (cores)"><NumberInput aria-label="CPU limit (cores)" min={0} step="0.01" disabled={form.cpuUnlimited} value={form.cpu} onChange={(event) => update("cpu", event.target.value)} /></Field>
        <Field label="Memory limit (GiB)"><NumberInput aria-label="Memory limit (GiB)" min={0} step="0.01" value={form.memoryGiB} onChange={(event) => update("memoryGiB", event.target.value)} /></Field>
        <Field label="GPU limit"><NumberInput aria-label="GPU limit" min={0} step={1} value={form.gpu} onChange={(event) => update("gpu", event.target.value)} /></Field>
        <Field label="Storage limit (GiB)"><NumberInput aria-label="Storage limit (GiB)" min={0} step="0.01" value={form.storageGiB} onChange={(event) => update("storageGiB", event.target.value)} /></Field>
        <Field label="Maximum applications"><NumberInput aria-label="Maximum applications" min={0} step={1} value={form.maxSingleApps} onChange={(event) => update("maxSingleApps", event.target.value)} /></Field>
        <Field label="Maximum volumes"><NumberInput aria-label="Maximum volumes" min={0} step={1} value={form.maxVolumes} onChange={(event) => update("maxVolumes", event.target.value)} /></Field>
      </div>
      <div className="rounded-lg border border-[#E1E7F0] p-4">
        <Toggle checked={form.cpuUnlimited} onChange={(checked) => update("cpuUnlimited", checked)} label="Unlimited CPU" description="Disable the aggregate tenant CPU allocation quota. The finite CPU limit is retained and restored when enforcement is re-enabled." />
        {quota.data !== null ? <p className="mt-3 text-xs text-[#718096]">Currently allocated: {allocated.toLocaleString(undefined, { maximumFractionDigits: 4 })} CPU cores.</p> : null}
      </div>
      {form.cpuUnlimited ? <Callout tone="warning" title="Unlimited CPU allocation">Tenant workloads are not capped by the aggregate CPU quota. Physical capacity, scheduler admission and per-application CPU limits still apply. Usage and billing continue to record actual CPU.</Callout> : null}
      {overLimit ? <Callout tone="warning" title="Current allocation exceeds this limit">Changing the tenant back to {finiteLimit} cores does not stop or throttle running workloads. CPU-increasing operations will be rejected until allocation is at or below the limit; reductions remain allowed.</Callout> : null}
      {error ? <Callout tone="danger" title="Quota update failed">{error}</Callout> : null}
      <Button variant="primary" disabled={working} onClick={() => void save()}>{working ? "Saving…" : "Save quota"}</Button>
    </div> : null}
  </Card>;
}



export function PlatformTenantsPage() {
  const tenants = useApi<unknown>("/api/platform/tenants", []);
  const rows = items<Row>(tenants.data);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [sort, setSort] = useState("updated-desc");
  const statuses = useMemo(() => Array.from(new Set(rows.map((row) => text(row.status, "Unknown")))).sort(), [rows]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = rows.filter((row) => {
      const haystack = [row.displayName, row.name, row.id, row.status].map((value) => text(value, "").toLowerCase()).join(" ");
      return (!needle || haystack.includes(needle)) && (status === "all" || text(row.status, "Unknown") === status);
    });
    return [...filtered].sort((a, b) => {
      if (sort === "name-asc") return text(valueOf(a, "displayName", "name")).localeCompare(text(valueOf(b, "displayName", "name")));
      const aTime = Date.parse(text(sort === "created-desc" ? a.createdAt : a.updatedAt, "")) || 0;
      const bTime = Date.parse(text(sort === "created-desc" ? b.createdAt : b.updatedAt, "")) || 0;
      return bTime - aTime;
    });
  }, [rows, query, status, sort]);
  return <main>
    <PageHeader eyebrow="Platform Admin" title="Tenants" description="Platform inventory only. Tenant contents remain isolated and require an explicit tenant membership." />
    <Callout tone="info" title="Tenant isolation is enforced">Platform Admin can see tenant identity and lifecycle state here, but this page intentionally provides no direct tenant workspace, billing, activity or administration links.</Callout>
    <Card className="mt-6 overflow-hidden">
      <div className="grid gap-3 border-b border-[#E1E7F0] p-4 md:grid-cols-[minmax(0,1fr)_180px_210px]">
        <SearchField value={query} onChange={setQuery} placeholder="Search tenants by name, ID or status" ariaLabel="Search tenants" />
        <Select aria-label="Filter tenants by status" value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">All statuses</option>{statuses.map((value) => <option key={value} value={value}>{titleCase(value)}</option>)}</Select>
        <Select aria-label="Sort tenants" value={sort} onChange={(event) => setSort(event.target.value)}><option value="updated-desc">Recently updated</option><option value="created-desc">Recently created</option><option value="name-asc">Name A–Z</option></Select>
      </div>
      {tenants.error ? <div className="p-5"><ErrorCard label="Tenants" error={tenants.error} retry={tenants.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={tenants.loading} columns={[{ key: "tenant", label: "Tenant" },{ key: "status", label: "Status" },{ key: "created", label: "Created" },{ key: "updated", label: "Updated" }]} rows={visible.map((row) => { const id = idOf(row); const name = text(valueOf(row, "displayName", "name"), "Unnamed tenant"); return { key: id || name, cells: { tenant: <div><strong className="block text-[#172033]">{name}</strong><span className="text-xs text-[#718096]">{text(row.name, id || "Tenant")}</span></div>, status: <StatusBadge tone={statusTone(row.status)}>{titleCase(row.status)}</StatusBadge>, created: formatDate(row.createdAt), updated: formatDate(row.updatedAt) } }; })} empty={<EmptyState icon={<UsersIcon />} title={rows.length ? "No tenants match the filters" : "No tenants"} description={rows.length ? "Change the search, status or sort controls to inspect other tenants." : "No tenant workspaces are registered."} />} footer={`${visible.length} of ${rows.length} tenant${rows.length === 1 ? "" : "s"}`} />}
    </Card>
    <PlatformTenantQuotaEditor tenants={rows} onSaved={tenants.reload} />
  </main>;
}

export function PlatformUsersPage() {
  const users = useApi<unknown>("/api/platform/users", []);
  const rows = items<Row>(users.data);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [sort, setSort] = useState("updated-desc");
  const statuses = useMemo(() => Array.from(new Set(rows.map((row) => text(row.status, "Unknown")))).sort(), [rows]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = rows.filter((row) => {
      const haystack = [row.displayName, row.email, row.id, row.status].map((value) => text(value, "").toLowerCase()).join(" ");
      return (!needle || haystack.includes(needle)) && (status === "all" || text(row.status, "Unknown") === status);
    });
    return [...filtered].sort((a, b) => {
      if (sort === "name-asc") return text(valueOf(a, "displayName", "email")).localeCompare(text(valueOf(b, "displayName", "email")));
      const aTime = Date.parse(text(sort === "created-desc" ? a.createdAt : a.updatedAt, "")) || 0;
      const bTime = Date.parse(text(sort === "created-desc" ? b.createdAt : b.updatedAt, "")) || 0;
      return bTime - aTime;
    });
  }, [rows, query, status, sort]);
  return <main>
    <PageHeader eyebrow="Platform Admin" title="Users" description="Global ResourcePortal user directory. This does not grant access to any user tenant workspace." />
    <Card className="mt-6 overflow-hidden">
      <div className="grid gap-3 border-b border-[#E1E7F0] p-4 md:grid-cols-[minmax(0,1fr)_180px_210px]">
        <SearchField value={query} onChange={setQuery} placeholder="Search users by name, email, ID or status" ariaLabel="Search users" />
        <Select aria-label="Filter users by status" value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">All statuses</option>{statuses.map((value) => <option key={value} value={value}>{titleCase(value)}</option>)}</Select>
        <Select aria-label="Sort users" value={sort} onChange={(event) => setSort(event.target.value)}><option value="updated-desc">Recently updated</option><option value="created-desc">Recently created</option><option value="name-asc">Name A–Z</option></Select>
      </div>
      {users.error ? <div className="p-5"><ErrorCard label="Users" error={users.error} retry={users.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={users.loading} columns={[{ key: "user", label: "User" },{ key: "status", label: "Status" },{ key: "created", label: "Created" },{ key: "updated", label: "Updated" }]} rows={visible.map((row) => ({ key: idOf(row) || text(row.email), cells: { user: <div><strong className="block text-[#172033]">{text(row.displayName, "Unnamed user")}</strong><span className="text-xs text-[#718096]">{text(row.email, "No email")}</span></div>, status: <StatusBadge tone={statusTone(row.status)}>{titleCase(row.status)}</StatusBadge>, created: formatDate(row.createdAt), updated: formatDate(row.updatedAt) } }))} empty={<EmptyState icon={<UsersIcon />} title={rows.length ? "No users match the filters" : "No users"} description={rows.length ? "Change the search, status or sort controls to inspect other users." : "No ResourcePortal users are registered."} />} footer={`${visible.length} of ${rows.length} user${rows.length === 1 ? "" : "s"}`} />}
    </Card>
  </main>;
}

export function platformCapacityAlias(appId: unknown) {
  const id = text(appId, "");
  return id ? "App …" + id.slice(-8) : "Application ID unavailable";
}
export function platformRemoteLocationLabel(row: Row) {
  const configured = text(valueOf(row, "displayName", "name"), "").trim();
  if (configured) return configured;
  const hostname = text(row.hostname, "").trim();
  if (hostname) return hostname;
  const nodeId = text(row.swarmNodeId, "").trim();
  if (nodeId) return "Swarm node …" + nodeId.slice(-8);
  const id = idOf(row);
  return id ? "Location …" + id.slice(-8) : "Location identifier unavailable";
}

export type InfrastructureSection = "overview" | "swarm" | "capacity" | "gpus" | "storage" | "locations" | "updates";
const infrastructureSections: { id: InfrastructureSection; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "swarm", label: "Swarm & nodes" },
  { id: "capacity", label: "Capacity & predictions" },
  { id: "gpus", label: "GPUs" },
  { id: "storage", label: "Storage backends" },
  { id: "locations", label: "Remote locations" },
  { id: "updates", label: "RP Updates" },
];

export function PlatformInfrastructurePage({section = "overview"}:{section?:InfrastructureSection}) {
  const swarm = useApi<Row>("/api/platform/swarm-cluster");
  const remotes = useApi<unknown>("/api/platform/remote-locations", []);
  const gpuDevices = useApi<unknown>("/api/platform/gpu-devices", []);
  const gpuTenants = useApi<unknown>("/api/platform/tenants", []);
  const [gpuTenantId, setGpuTenantId] = useState("");
  const [gpuQuota, setGpuQuota] = useState(0);
  const [gpuBaseQuota, setGpuBaseQuota] = useState({
    cpu: "", memoryGiB: "", storageGiB: "", maxSingleApps: "", maxVolumes: "",
  });
  const backends = useApi<unknown>("/api/platform/storage-backends", []);
  const usage = useApi<Row>("/api/platform/resource-usage");
  const capacity = useApi<Row>("/api/platform/capacity");
  const release = useApi<Row>("/api/platform/release");
  const [capacitySearch, setCapacitySearch] = useState("");
  const [selectedRemote, setSelectedRemote] = useState<Row>();
  const [remoteDetails, setRemoteDetails] = useState<Row>();
  const [remoteDetailsError, setRemoteDetailsError] = useState<unknown>();
  const remoteDetailsRequestId = useRef(0);
  const [gpuRecovery, setGpuRecovery] = useState<Row>();
  const [capacitySort, setCapacitySort] = useState<"app"|"predicted"|"confidence">("predicted");
  const [capacityPage, setCapacityPage] = useState(0);
  const capacityPageSize = 10;
  const [capacitySettings, setCapacitySettings] = useState({
    mode: "Hybrid",
    telemetryIntervalSeconds: "30",
    exactRetentionDays: "7",
    predictionWindowDays: "30",
    rareEventRetentionDays: "90",
    predictionPercentile: "99",
    applicationMarginPercent: "15",
    nodeSafetyBufferPercent: "20",
    maxTelemetryAgeSeconds: "90",
    minimumSystemReserveMiB: "1024",
  });
  const [busy, setBusy] = useState<string>();
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateConfirmation, setUpdateConfirmation] = useState("");
  const [updateTargetVersion, setUpdateTargetVersion] = useState("");
  const [updateOperationId, setUpdateOperationId] = useState<string>();
  const updateOperation = useApi<Row>(updateOperationId ? `/api/platform/operations/${encodeURIComponent(updateOperationId)}` : undefined);
  const updateTargets = Array.isArray(release.data?.availableTargets) ? (release.data.availableTargets as Row[]).filter((target) => typeof target.version === "string" && target.version !== "") : [];
  const eligibleUpdateTargets = updateTargets.filter((target) => target.updateEligible === true);
  const selectedUpdateTarget = updateTargets.find((target) => target.version === updateTargetVersion);
  const updateTargetEligible = selectedUpdateTarget ? selectedUpdateTarget.updateEligible === true : updateTargets.length === 0 && release.data?.updateEligible === true;
  const updateStartAvailable = eligibleUpdateTargets.length > 0 || (updateTargets.length === 0 && release.data?.updateEligible === true);
  const selectedRollbackAvailable = selectedUpdateTarget ? selectedUpdateTarget.automaticRollbackAvailable === true : release.data?.automaticRollbackAvailable === true;
  const selectedRollbackPolicy = selectedUpdateTarget ? selectedUpdateTarget.rollbackPolicy : release.data?.rollbackPolicy;
  const selectedRollbackReason = selectedUpdateTarget ? selectedUpdateTarget.rollbackReason : release.data?.rollbackReason;
  useEffect(()=>{if(!updateOperationId)return;const handle=window.setInterval(()=>void updateOperation.reload(),4000);return()=>window.clearInterval(handle);},[updateOperationId,updateOperation.reload]);
  useEffect(()=>{const status=text(updateOperation.data?.status,"");if(!updateOperationId||!["Succeeded","Failed","RolledBack","RollbackFailed"].includes(status))return;if(status==="Succeeded")toast.success("ResourcePortal update completed.");else toast.error(`ResourcePortal update ended with ${status}. Verify the current version and operation events.`);setUpdateOperationId(undefined);void release.reload();},[updateOperationId,updateOperation.data?.status]);
  useEffect(()=>{
    const policy=asRecord(capacity.data?.policy);
    if(!Object.keys(policy).length)return;
    setCapacitySettings({
      mode:text(policy.mode,"Hybrid"),
      telemetryIntervalSeconds:String(numberOf(policy.telemetryIntervalSeconds,30)),
      exactRetentionDays:String(numberOf(policy.exactRetentionDays,7)),
      predictionWindowDays:String(numberOf(policy.predictionWindowDays,30)),
      rareEventRetentionDays:String(numberOf(policy.rareEventRetentionDays,90)),
      predictionPercentile:String(numberOf(policy.predictionPercentile,99)),
      applicationMarginPercent:String(numberOf(policy.applicationMarginPercent,15)),
      nodeSafetyBufferPercent:String(numberOf(policy.nodeSafetyBufferPercent,20)),
      maxTelemetryAgeSeconds:String(numberOf(policy.maxTelemetryAgeSeconds,90)),
      minimumSystemReserveMiB:String(Math.round(numberOf(policy.minimumSystemReserveBytes,1073741824)/1048576)),
    });
  },[capacity.data]);
  const remoteRows = items<Row>(remotes.data); const backendRows = items<Row>(backends.data); const gpuRows = items<Row>(gpuDevices.data); const gpuTenantRows = items<Row>(gpuTenants.data);
  const selectedGpuTenant = gpuTenantRows.find((item)=>idOf(item)===gpuTenantId);
  const needsBaseGpuQuota = Boolean(gpuTenantId) && Boolean(selectedGpuTenant) &&
    (selectedGpuTenant?.quota === null || selectedGpuTenant?.quota === undefined);
  const fullBaseQuota = {
    cpu: Number(gpuBaseQuota.cpu),
    memoryBytes: Number(gpuBaseQuota.memoryGiB)*1073741824,
    storageBytes: Number(gpuBaseQuota.storageGiB)*1073741824,
    maxSingleApps: Number(gpuBaseQuota.maxSingleApps),
    maxVolumes: Number(gpuBaseQuota.maxVolumes),
  };
  const gpuBaseValid = !needsBaseGpuQuota || (
    Object.values(gpuBaseQuota).every((value)=>value.trim()!=="") &&
    Number.isFinite(fullBaseQuota.cpu) && fullBaseQuota.cpu>=0 &&
    Number.isSafeInteger(fullBaseQuota.memoryBytes) && fullBaseQuota.memoryBytes>=0 &&
    Number.isSafeInteger(fullBaseQuota.storageBytes) && fullBaseQuota.storageBytes>=0 &&
    Number.isSafeInteger(fullBaseQuota.maxSingleApps) && fullBaseQuota.maxSingleApps>=0 &&
    Number.isSafeInteger(fullBaseQuota.maxVolumes) && fullBaseQuota.maxVolumes>=0
  );
  async function run(label: string, path: string, reload?: () => Promise<void>) { setBusy(label); try { await apiRequest(path, { method: "POST" }); if (reload) await reload(); toast.success(`${label} completed.`); } catch (error) { toast.error(`${label} failed: ${readableError(error)}`); } finally { setBusy(undefined); } }
  async function setStorageMaintenance(row: Row, enabled: boolean) { const id = idOf(row); if (!id) return; const label = enabled ? "Enter storage maintenance" : "Exit storage maintenance"; setBusy(label); try { await apiRequest(`/api/platform/storage-backends/${encodeURIComponent(id)}/maintenance`, { method: "PATCH", body: { enabled } }); await backends.reload(); toast.success(enabled ? "Storage backend entered maintenance." : "Storage backend left maintenance."); } catch (error) { toast.error(`Storage backend maintenance update failed: ${readableError(error)}`); } finally { setBusy(undefined); } }
  async function requestPlatformUpdate() { const targetVersion=text(updateTargetVersion,""); if(!targetVersion)return; setBusy("Update ResourcePortal"); try { const operation=await apiRequest<Row>("/api/platform/release/update",{method:"POST",body:{targetVersion,confirmation:updateConfirmation}}); if(typeof operation.id==="string")setUpdateOperationId(operation.id);window.dispatchEvent(new Event("rp-upgrade-started"));setUpdateOpen(false); setUpdateConfirmation(""); setUpdateTargetVersion(""); toast.success(`ResourcePortal update to v${targetVersion} started. The UI may reconnect while services roll out.`); } catch(error){ toast.error(`ResourcePortal update failed to start: ${readableError(error)}`); } finally { setBusy(undefined); } }
  function closeLocationDetails() {
    // Invalidate even an in-flight GET so a closed or superseded dialog
    // cannot display another location's private operational details.
    remoteDetailsRequestId.current += 1;
    setSelectedRemote(undefined);
    setRemoteDetails(undefined);
    setRemoteDetailsError(undefined);
  }
  async function loadLocationDetails(row: Row) {
    const id = idOf(row);
    if (!id) return;
    const requestId = ++remoteDetailsRequestId.current;
    setSelectedRemote(row);
    setRemoteDetails(undefined);
    setRemoteDetailsError(undefined);
    try {
      const latest = await apiRequest<Row>("/api/platform/remote-locations/"+encodeURIComponent(id));
      if (remoteDetailsRequestId.current !== requestId) return;
      if (idOf(latest) !== id) throw new Error("Remote location details identity mismatch");
      setRemoteDetails(latest);
    } catch (error) {
      if (remoteDetailsRequestId.current === requestId) { setRemoteDetailsError(error); toast.error("Location details unavailable: "+readableError(error)); }
    }
  }
  async function changeLocationMaintenance(row: Row) {
    const id = idOf(row);
    if (!id || !remoteDetails || idOf(remoteDetails) !== id) return;
    const enabled = remoteDetails.maintenance !== true;
    setBusy("Remote location maintenance");
    try {
      const operation = await apiRequest<Row>("/api/platform/remote-locations/"+encodeURIComponent(id)+"/maintenance", {
        method:"PATCH", body:{enabled},
      });
      toast.success("Maintenance operation requested: "+text(operation.id,"track in platform Operations"));
      await remotes.reload();
      closeLocationDetails();
    } catch (error) { toast.error("Maintenance request failed: "+readableError(error)); }
    finally { setBusy(undefined); }
  }
  async function requestGpuDiagnostics(row: Row, recover: boolean) {
    const uuid = text(row.uuid,"");
    if (!/^GPU-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid)) return;
    setBusy("GPU diagnostic");
    try {
      const operation = await apiRequest<Row>("/api/platform/gpu-devices/"+encodeURIComponent(uuid)+"/"+(recover?"recover":"diagnose"),{
        method:"POST", ...(recover ? {body:{releaseIfUnavailable:false}} : {}),
      });
      toast.success("GPU operation accepted: "+text(operation.id,"track in platform Operations"));
      await gpuDevices.reload();
      setGpuRecovery(undefined);
    } catch(error) { toast.error("GPU operation failed: "+readableError(error)); }
    finally { setBusy(undefined); }
  }
  async function saveCapacitySettings() {
    setBusy("Save capacity policy");
    try {
      await apiRequest("/api/platform/capacity/settings", {
        method: "PATCH",
        body: {
          mode: capacitySettings.mode,
          telemetryIntervalSeconds: Number(capacitySettings.telemetryIntervalSeconds),
          exactRetentionDays: Number(capacitySettings.exactRetentionDays),
          predictionWindowDays: Number(capacitySettings.predictionWindowDays),
          rareEventRetentionDays: Number(capacitySettings.rareEventRetentionDays),
          predictionPercentile: Number(capacitySettings.predictionPercentile),
          applicationMarginPercent: Number(capacitySettings.applicationMarginPercent),
          nodeSafetyBufferPercent: Number(capacitySettings.nodeSafetyBufferPercent),
          maxTelemetryAgeSeconds: Number(capacitySettings.maxTelemetryAgeSeconds),
          minimumSystemReserveBytes: String(Number(capacitySettings.minimumSystemReserveMiB) * 1048576),
        },
      });
      await capacity.reload();
      toast.success("Capacity policy updated.");
    } catch (error) {
      toast.error("Capacity policy update failed: " + readableError(error));
    } finally {
      setBusy(undefined);
    }
  }
  const swarmRow = asRecord(swarm.data); const swarmState = text(valueOf(swarmRow, "health", "status"), "Unknown");
  const usageRow = asRecord(usage.data);
  const cpuUsed = numberOf(usageRow.cpuUsedNano, 0) / 1_000_000_000;
  const cpuTotal = numberOf(usageRow.cpuTotalNano, 0) / 1_000_000_000;
  const memoryUsed = numberOf(usageRow.memoryUsedBytes, 0);
  const memoryTotal = numberOf(usageRow.memoryTotalBytes, 0);
  const storageUsed = numberOf(usageRow.storageUsedBytes, 0);
  const storageTotal = numberOf(usageRow.storageTotalBytes, 0);
  const gpuUsed = numberOf(usageRow.gpuUsed, 0);
  const gpuTotal = numberOf(usageRow.gpuTotal, 0);
  const liveUsageAvailable = usageRow.liveUsageAvailable === true;
  const liveUsageReason = text(usageRow.liveUsageReason, "Live host usage unavailable");
  const capacityRow = asRecord(capacity.data);
  const hybridBudget = asRecord(capacityRow.hybridBudget);
  const capacityNode = asRecord(capacityRow.latestNode);
  const capacityNodes = items<Row>(capacityRow.nodes);
  const capacityPredictions = items<Row>(capacityRow.predictions);
  // Only operate on the platform-scoped identifiers already returned by this
  // endpoint. No cross-tenant name lookups or private application enrichment.
  const visibleCapacityPredictions = capacityPredictions
    .filter(item=>text(item.appId).toLowerCase().includes(capacitySearch.trim().toLowerCase()))
    .sort((a,b)=>{
      if (capacitySort === "app") return text(a.appId).localeCompare(text(b.appId));
      const field = capacitySort === "confidence" ? "confidence" : "predictedBytes";
      // Predicted bytes can exceed JS's safe integer range: sort integer
      // quantities without rounding away close, large predictions.
      if (field === "predictedBytes") {
        const bytes = (value: unknown) => { try { return BigInt(String(value ?? 0)); } catch { return 0n; } };
        const aBytes = bytes(a.predictedBytes);
        const bBytes = bytes(b.predictedBytes);
        if (aBytes !== bBytes) return aBytes > bBytes ? -1 : 1;
      } else {
        const confidenceDifference = numberOf(b.confidence, 0) - numberOf(a.confidence, 0);
        if (confidenceDifference !== 0) return confidenceDifference;
      }
      return text(a.appId).localeCompare(text(b.appId));
    });
  const capacityPages = Math.max(1,Math.ceil(visibleCapacityPredictions.length/capacityPageSize));
  const currentCapacityPage = Math.min(capacityPage,capacityPages-1);
  const pagedCapacityPredictions = visibleCapacityPredictions.slice(currentCapacityPage*capacityPageSize,(currentCapacityPage+1)*capacityPageSize);

  const capacityPolicy = asRecord(capacityRow.policy);
  const capacityMode = text(capacityPolicy.mode,"Hybrid");
  const capacityTelemetryState = asRecord(capacityRow.telemetryState);
  const retainedSamples = numberOf(capacityRow.observations, NaN);
  const hasNodeTelemetry = capacityNodes.some(item => item.nodeMemoryAvailableBytes !== null && item.nodeMemoryAvailableBytes !== undefined);
  const hasMeasuredPrediction = capacityPredictions.some(item => item.usedPolicyFallback !== true && numberOf(item.sampleCount, 0) > 0);
  const predictionSummary = capacityPredictions.length === 0 ? "No prediction history" : formatBytes(capacityRow.predictedDemandBytes);
  const predictionExplanation = !capacityPredictions.length ? "No application predictions yet; zero is not a measured demand." :
    !hasMeasuredPrediction ? "Conservative policy fallback; no positive measured memory demand is available for predictions." :
    "Worst-node same-time P99 " + formatBytes(capacityRow.nodePredictedP99Bytes);
  const pct = (used: number, total: number) => total > 0 ? `${Math.round((used / total) * 100)}% used` : "Capacity unavailable";
  return <main>
    <PageHeader eyebrow="Platform Admin" title="Infrastructure" description="Swarm health, capacity, GPUs, storage backends, remote locations and updates in separate workspaces."
      actions={section==="swarm" ? <Button variant="primary" disabled={busy === "Reconcile Swarm cluster"} onClick={() => void run("Reconcile Swarm cluster", "/api/platform/swarm-cluster/reconcile", swarm.reload)}>Reconcile Swarm cluster</Button> : undefined} />
    <nav aria-label="Infrastructure workspaces" className="mt-5 flex flex-wrap gap-2 border-b border-[#D7E0EC] pb-3">
      {infrastructureSections.map(item => <a key={item.id} href={`/platform/infrastructure/${item.id}`}
        aria-current={section===item.id ? "page" : undefined}
        className={`rounded-md border px-3 py-2 text-sm font-semibold ${section===item.id?"border-[#1769E0] bg-[#E7F1FF] text-[#0F4F9B]":"border-[#D7E0EC] text-[#526070] hover:bg-[#F5F8FC]"}`}>
        {item.label}
      </a>)}
    </nav>
    {section==="overview" ? <>
    <section className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-label="Infrastructure summary">
      <MetricCard label="Swarm health" value={swarmState} icon={<ServerIcon />} tone={statusTone(swarmState)} loading={swarm.loading} error={swarm.error} />
      <MetricCard label="Nodes" value={String(numberOf(valueOf(swarmRow, "nodeCount", "nodes"), 0))} icon={<GridIcon />} loading={swarm.loading} error={swarm.error} />
      <MetricCard label="Remote locations" value={String(remoteRows.length)} icon={<NetworkIcon />} loading={remotes.loading} error={remotes.error} />
      <MetricCard label="Storage backends" value={String(backendRows.length)} icon={<NetworkIcon />} loading={backends.loading} error={backends.error} />
    </section>
    <section className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-label="Current platform resource usage">
      <MetricCard label="CPU usage" value={liveUsageAvailable ? `${cpuUsed.toFixed(2)} / ${cpuTotal.toFixed(2)} cores` : "Unavailable"} detail={liveUsageAvailable ? `Live host measurement · ${pct(cpuUsed, cpuTotal)}` : liveUsageReason} loading={usage.loading} error={usage.error} />
      <MetricCard label="Memory usage" value={liveUsageAvailable ? `${formatBytes(memoryUsed)} / ${formatBytes(memoryTotal)}` : "Unavailable"} detail={liveUsageAvailable ? `Live host measurement · ${pct(memoryUsed, memoryTotal)}` : liveUsageReason} loading={usage.loading} error={usage.error} />
      <MetricCard label="Storage usage" value={`${formatBytes(storageUsed)} / ${formatBytes(storageTotal)}`} detail={pct(storageUsed, storageTotal)} loading={usage.loading} error={usage.error} />
      <MetricCard label="GPU usage" value={`${gpuUsed} / ${gpuTotal}`} detail={pct(gpuUsed, gpuTotal)} loading={usage.loading} error={usage.error} />
    </section>
    </> : null}
    <div className="mt-6 space-y-6">
      {section==="capacity" ? <Card className="overflow-hidden">
        <SectionTitle eyebrow="Capacity" title="Capacity & Predictions" description="Physical memory, hard limits, predicted demand, deployment reservations and capacity-mode safety controls. Unlimited disables platform RAM admission while CPU, storage and tenant quotas stay enforced." action={<Button size="sm" onClick={()=>void capacity.reload()}>Refresh capacity</Button>} />
        {capacity.error ? <div className="p-5"><ErrorCard label="Capacity diagnostics" error={capacity.error} retry={capacity.reload}/></div> : <div className="space-y-5 p-5">
          <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5" aria-label="Capacity prediction summary">
            <MetricCard label="Physical RAM available" value={capacityRow.physicalMemoryAvailableBytes ? formatBytes(capacityRow.physicalMemoryAvailableBytes) : "Unavailable"} detail={capacityRow.physicalMemoryTotalBytes ? "of "+formatBytes(capacityRow.physicalMemoryTotalBytes)+" total" : "No fresh node telemetry"} loading={capacity.loading} />
            <MetricCard label="Hard limits" value={formatBytes(capacityRow.hardLimitBytes)} detail="Running container hard-limit total" loading={capacity.loading} />
            <MetricCard label="Predicted demand" value={predictionSummary} detail={predictionExplanation} loading={capacity.loading} />
            <MetricCard label="Pre-growth headroom" value={hasNodeTelemetry ? formatBytes(capacityRow.minimumNodeHeadroomBytes) : "Unavailable"} detail={hasNodeTelemetry ? "Before predicted growth and in-flight demand; not deployable RAM" : "No current node telemetry; zero is not a measured headroom"} loading={capacity.loading} />
            <MetricCard label="Hybrid deployable budget" value={capacityMode==="Unlimited"?"Not enforced":hybridBudget.deployableHeadroomBytes !== undefined ? formatBytes(hybridBudget.deployableHeadroomBytes) : "Unavailable"} detail={capacityMode==="Unlimited"?"RAM admission is disabled in Unlimited mode; CPU, storage and tenant quotas still apply":hybridBudget.deployableHeadroomBytes !== undefined ? "Estimated additional predicted demand on the limiting node; not a placement guarantee" : "No usable Hybrid admission decision; Strict or fallback rules apply"} loading={capacity.loading} />
            <MetricCard label="Safety reserve" value={formatBytes(capacityRow.safetyReserveBytes)} detail={String(numberOf(capacityPolicy.nodeSafetyBufferPercent,20))+"% node buffer · "+String(Array.isArray(capacityRow.activeDeploymentReservations)?capacityRow.activeDeploymentReservations.length:0)+" active deployment reservation(s)"} loading={capacity.loading} />
          </section>
          <DetailList columns={3} items={[
            {label:"Mode",value:<StatusBadge tone={capacityMode==="Hybrid"?"success":capacityMode==="Unlimited"?"info":"warning"}>{text(capacityPolicy.mode,"Unknown")}</StatusBadge>},
            {label:"Telemetry confidence",value:capacityPredictions.length?String(Math.round(Math.min(...capacityPredictions.map((item)=>numberOf(item.confidence,0)))*100))+"% minimum":"No application history"},
            {label:"Samples retained",value:Number.isFinite(retainedSamples) && retainedSamples > 0 ? String(retainedSamples) : "No samples"},
            {label:"Fresh observation",value:formatDate(capacityNode.observedAt)},
            {label:"Worker snapshot",value:formatDate(capacityTelemetryState.lastSuccessAt)},
            {label:"Predicted additional growth",value:hybridBudget.predictedExistingGrowthBytes !== undefined ? formatBytes(hybridBudget.predictedExistingGrowthBytes) : "Unavailable"},
            {label:"In-flight predicted demand",value:hybridBudget.inFlightPredictedBytes !== undefined ? formatBytes(hybridBudget.inFlightPredictedBytes) : "Unavailable"},
            {label:"Telemetry status",value:capacityMode==="Unlimited"?"Not used in Unlimited mode":capacityRow.telemetryFresh===true?"Fresh published snapshot":capacityRow.telemetryFresh===false?"Unavailable or stale — Hybrid may fall back to Strict":"Unknown"},
          ]}/>
          <div>
            <h3 className="text-sm font-semibold text-[#172033]">Swarm nodes</h3>
            <div className="mt-3 overflow-hidden rounded-lg border border-[#E1E7F0]">
              <DataTable embedded className="rounded-none border-0" loading={capacity.loading} columns={[
                {key:"node",label:"Node ID"},{key:"available",label:"MemAvailable"},{key:"total",label:"Physical RAM"},{key:"psi",label:"PSI avg10"},{key:"observed",label:"Observed"}
              ]} rows={capacityNodes.map((item)=>({key:text(item.nodeId),cells:{
                node:<code className="text-xs">{text(item.nodeId)}</code>,
                available:formatBytes(item.nodeMemoryAvailableBytes),
                total:formatBytes(item.nodeMemoryTotalBytes),
                psi:"some "+String(numberOf(item.memoryPsiSomeAvg10,0).toFixed(2))+" · full "+String(numberOf(item.memoryPsiFullAvg10,0).toFixed(2)),
                observed:formatDate(item.observedAt),
              }}))} empty={<EmptyState title="No fresh node telemetry" description="Hybrid falls back to Strict when authenticated telemetry does not cover every schedulable Swarm node."/>}/>
            </div>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-[#172033]">Application predictions</h3>
            <p className="mt-1 text-xs leading-5 text-[#526070]">P99 is the historical 99th-percentile memory; 7d peak is the highest observed seven-day peak. Prediction includes policy margins and may use a conservative fallback. Confidence reflects history coverage, not a guarantee. A missing sample is never shown as 0 B of measured usage.</p>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <Field label="Find application ID"><input className="w-full rounded-md border border-[#CAD4E1] bg-white px-3 py-2 text-sm" value={capacitySearch} onChange={event=>{setCapacitySearch(event.target.value);setCapacityPage(0);}} placeholder="Search platform-visible application IDs" /></Field>
              <Field label="Sort predictions"><Select value={capacitySort} onChange={event=>{setCapacitySort(event.target.value as "app"|"predicted"|"confidence");setCapacityPage(0);}}><option value="predicted">Predicted memory (highest)</option><option value="confidence">Confidence (highest)</option><option value="app">Application ID (A–Z)</option></Select></Field>
              <p role="status" className="text-xs text-[#526070]">{visibleCapacityPredictions.length} of {capacityPredictions.length} predictions · page {currentCapacityPage+1} of {capacityPages}</p>
            </div>
            <div className="mt-3 overflow-hidden rounded-lg border border-[#E1E7F0]">
              <DataTable embedded className="rounded-none border-0" loading={capacity.loading} columns={[
                {key:"app",label:"Application ID"},{key:"samples",label:"Samples"},{key:"predicted",label:"Predicted"},{key:"p99",label:"P99"},{key:"peak",label:"7d peak"},{key:"confidence",label:"Confidence"},{key:"oom",label:"OOM events"}
              ]} rows={pagedCapacityPredictions.map((item)=>({key:text(item.appId),cells:{
                app:<div className="min-w-0 text-xs">
                  <strong className="block">{platformCapacityAlias(item.appId)}</strong>
                  <code className="block break-all">{text(item.appId,"ID unavailable")}</code>
                  <p className="mt-1 text-[#526070]">Platform-scoped operational alias only; tenant-private application names are not retrieved.</p>
                  {text(item.appId) ? <Button size="sm" variant="ghost" onClick={()=>void navigator.clipboard.writeText(text(item.appId))}>Copy application ID</Button> : null}
                </div>,
                samples:item.sampleCount === undefined || item.sampleCount === null ? "Not reported" : numberOf(item.sampleCount,0) === 0 ? "No samples" : String(numberOf(item.sampleCount,0)),
                predicted:item.usedPolicyFallback === true || numberOf(item.sampleCount,NaN) === 0 ? `${formatBytes(item.predictedBytes)} (policy fallback)` : formatBytes(item.predictedBytes),
                p99:numberOf(item.sampleCount,NaN) === 0 ? "No samples" : formatBytes(item.p99Bytes),
                peak:numberOf(item.sampleCount,NaN) === 0 ? "No samples" : formatBytes(item.max7dBytes),
                confidence:item.confidence === undefined || item.confidence === null ? "Unavailable" : `${Math.round(numberOf(item.confidence,0)*100)}%${item.usedPolicyFallback === true || numberOf(item.sampleCount,NaN) === 0 ? " · fallback" : ""}`,
                oom:numberOf(item.sampleCount,NaN) === 0 ? "No samples" : text(item.recentOomEvents,"0"),
              }}))} empty={<EmptyState title={capacityPredictions.length ? "No matching applications" : "No prediction history yet"} description={capacityPredictions.length ? "Change the application ID search to see more results." : "Hybrid starts conservatively from fresh telemetry and improves confidence as 7/30/90-day history accumulates."}/>}/>
            </div>
            <div className="mt-3 flex items-center justify-between gap-3">
              <span className="text-xs text-[#526070]">Showing {visibleCapacityPredictions.length ? currentCapacityPage*capacityPageSize+1 : 0}–{Math.min((currentCapacityPage+1)*capacityPageSize,visibleCapacityPredictions.length)} of {visibleCapacityPredictions.length}</span>
              <div className="flex gap-2"><Button variant="secondary" disabled={currentCapacityPage===0} onClick={()=>setCapacityPage(Math.max(0,currentCapacityPage-1))}>Previous predictions</Button><Button variant="secondary" disabled={currentCapacityPage>=capacityPages-1} onClick={()=>setCapacityPage(Math.min(capacityPages-1,currentCapacityPage+1))}>Next predictions</Button></div>
            </div>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-[#172033]">Capacity policy</h3>
            <p className="mt-1 text-xs text-[#718096]">Settings are validated server-side against safe ranges. Strict remains the fail-safe comparison mode. Unlimited removes platform RAM admission; CPU, storage and tenant quotas are never relaxed.</p>
            <div className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-5">
              <Field label="Mode"><Select value={capacitySettings.mode} onChange={(e)=>setCapacitySettings((v)=>({...v,mode:e.target.value}))}><option value="Hybrid">Hybrid</option><option value="Strict">Strict</option><option value="Unlimited">Unlimited</option></Select></Field>
              <Field label="Telemetry (sec)"><NumberInput min={10} max={300} value={capacitySettings.telemetryIntervalSeconds} onChange={(e)=>setCapacitySettings((v)=>({...v,telemetryIntervalSeconds:e.target.value}))}/></Field>
              <Field label="Exact history (days)"><NumberInput min={1} max={7} value={capacitySettings.exactRetentionDays} onChange={(e)=>setCapacitySettings((v)=>({...v,exactRetentionDays:e.target.value}))}/></Field>
              <Field label="Prediction window (days)"><NumberInput min={7} max={30} value={capacitySettings.predictionWindowDays} onChange={(e)=>setCapacitySettings((v)=>({...v,predictionWindowDays:e.target.value}))}/></Field>
              <Field label="Rare history (days)"><NumberInput min={30} max={90} value={capacitySettings.rareEventRetentionDays} onChange={(e)=>setCapacitySettings((v)=>({...v,rareEventRetentionDays:e.target.value}))}/></Field>
              <Field label="Prediction percentile"><Select value={capacitySettings.predictionPercentile} onChange={(e)=>setCapacitySettings((v)=>({...v,predictionPercentile:e.target.value}))}><option value="99">P99</option><option value="95">P95</option></Select></Field>
              <Field label="App margin (%)"><NumberInput min={5} max={50} value={capacitySettings.applicationMarginPercent} onChange={(e)=>setCapacitySettings((v)=>({...v,applicationMarginPercent:e.target.value}))}/></Field>
              <Field label="Node buffer (%)"><NumberInput min={10} max={50} value={capacitySettings.nodeSafetyBufferPercent} onChange={(e)=>setCapacitySettings((v)=>({...v,nodeSafetyBufferPercent:e.target.value}))}/></Field>
              <Field label="Max telemetry age (sec)"><NumberInput min={30} max={300} value={capacitySettings.maxTelemetryAgeSeconds} onChange={(e)=>setCapacitySettings((v)=>({...v,maxTelemetryAgeSeconds:e.target.value}))}/></Field>
              <Field label="Min system reserve (MiB)"><NumberInput min={256} max={32768} value={capacitySettings.minimumSystemReserveMiB} onChange={(e)=>setCapacitySettings((v)=>({...v,minimumSystemReserveMiB:e.target.value}))}/></Field>
            </div>
            <div className="mt-4 flex justify-end"><Button variant="primary" disabled={busy==="Save capacity policy"} onClick={()=>void saveCapacitySettings()}>{busy==="Save capacity policy"?"Saving…":"Save capacity policy"}</Button></div>
          </div>
        </div>}
      </Card> : null}
      {section==="updates" ? <Card className="overflow-hidden"><SectionTitle eyebrow="Release" title="ResourcePortal version" description="Current deployment and latest stable release." action={<Button variant="primary" disabled={Boolean(busy)||release.loading||!updateStartAvailable} onClick={()=>{setUpdateConfirmation("");setUpdateTargetVersion(text(eligibleUpdateTargets[0]?.version,text(release.data?.latestVersion,"")));setUpdateOpen(true);}}>Update ResourcePortal</Button>} /><div className="space-y-4 p-5">{release.error?<ErrorCard label="Release status" error={release.error} retry={release.reload}/>:<><DetailList columns={3} items={[{label:"Current version",value:text(release.data?.currentVersion,"Unknown")},{label:"Latest version",value:text(release.data?.latestVersion,"Unavailable")},{label:"Automatic rollback",value:release.data?.automaticRollbackAvailable===true?"Available":release.data?.rollbackPolicy?"Unavailable ("+text(release.data.rollbackPolicy)+")":"Unknown"}]}/>{release.data?.updateEligible===true?<Callout tone="warning" title="Update available">The update runs through the production installer in an independent updater container. The control plane can restart while the update is in progress.</Callout>:null}{release.data?.updateAvailable===true && release.data?.updateEligible!==true?<Callout tone="warning" title={eligibleUpdateTargets.length>0?"Latest release cannot be applied directly":"Update blocked: source version unsupported"}>The latest release manifest does not certify this installation as a supported upgrade source. Supported sources: {Array.isArray(release.data?.supportedFromVersions)&&release.data.supportedFromVersions.length ? release.data.supportedFromVersions.join(", ") : "Not verified"}. Reason: {text(release.data?.sourceSupportReason,"Unknown")}. {eligibleUpdateTargets.length>0?`Select an eligible intermediate target in the update dialog: ${eligibleUpdateTargets.map((target)=>`v${text(target.version)}`).join(", ")}.`:"No eligible higher version is currently available. No upgrade can be started from this UI until compatibility is confirmed."}</Callout>:null}{release.data?.updateEligible===true?<p className="text-xs text-[#526070]">Upgrade compatible: source v{text(release.data?.currentVersion)} is supported by the v{text(release.data?.latestVersion)} release manifest. Supported source versions: {Array.isArray(release.data?.supportedFromVersions) ? release.data.supportedFromVersions.join(", ") : "Unavailable"}.</p>:null}{release.data?.releaseFeedAvailable===false?<Callout tone="warning" title="Release feed unavailable">The current version remains available. Retry when the release feed is reachable; manual CLI fallback is not required.</Callout>:null}</>}</div></Card> : null}
      {section==="gpus" ? <Card className="overflow-hidden">
        <SectionTitle eyebrow="Compute policy" title="Tenant GPU permissions" description="Platform Admin grants physical GPU quota, counted once per distinct GPU a tenant shares. Lowering quota below active distinct allocations is rejected." />
        <div className="grid items-end gap-4 p-5 md:grid-cols-[minmax(0,1fr)_120px_auto]">
          <Field label="Tenant">
            <Select aria-label="GPU quota tenant" value={gpuTenantId} onChange={(event)=>{
              const id=event.target.value; setGpuTenantId(id);
              setGpuQuota(numberOf(asRecord(gpuTenantRows.find((item)=>idOf(item)===id)?.quota).gpu,0));
              setGpuBaseQuota({ cpu:"",memoryGiB:"",storageGiB:"",maxSingleApps:"",maxVolumes:"" });
            }}>
              <option value="">Select tenant</option>
              {gpuTenantRows.map((tenant)=><option key={idOf(tenant)} value={idOf(tenant)}>{text(valueOf(tenant,"displayName","name"),"Unknown tenant")}</option>)}
            </Select>
          </Field>
          <Field label="Max GPUs">
            <NumberInput aria-label="GPU quota limit" min={0} max={128} step={1} value={gpuQuota} onChange={(event)=>setGpuQuota(Number(event.target.value))}/>
          </Field>
          <Button variant="primary" disabled={!gpuTenantId||Boolean(busy)||!Number.isSafeInteger(gpuQuota)||gpuQuota<0||gpuQuota>128||!gpuBaseValid} onClick={()=>{
            setBusy("Update GPU quota");
            void apiRequest("/api/platform/tenants/"+encodeURIComponent(gpuTenantId)+"/quota",{method:"PATCH",body:needsBaseGpuQuota?{...fullBaseQuota,gpu:gpuQuota}:{gpu:gpuQuota}})
              .then(async()=>{await gpuTenants.reload();toast.success("GPU entitlement updated.");})
              .catch((error)=>toast.error("GPU quota update failed: "+readableError(error)))
              .finally(()=>setBusy(undefined));
          }}>Save GPU quota</Button>
        </div>
        {needsBaseGpuQuota?<div className="px-5 pb-5">
          <Callout tone="warning" title="Base quota required">This tenant does not yet have any resource quota. Set all initial capacity limits before granting GPU access. Existing tenant quotas are never replaced by this form.</Callout>
          <div className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-5">
            {([
              ["cpu","CPU cores","0.25"],
              ["memoryGiB","Memory (GiB)","1"],
              ["storageGiB","Storage (GiB)","1"],
              ["maxSingleApps","Max apps","1"],
              ["maxVolumes","Max volumes","1"],
            ] as const).map(([key,label,step])=><Field key={key} label={label} required>
              <NumberInput aria-label={"Base quota "+label} min={0} step={step}
                value={gpuBaseQuota[key]} onChange={(event)=>setGpuBaseQuota((current)=>({...current,[key]:event.target.value}))}/>
            </Field>)}
          </div>
        </div>:null}
        {gpuTenants.error?<div className="px-5 pb-4"><ErrorCard label="GPU permissions" error={gpuTenants.error} retry={gpuTenants.reload}/></div>:null}
      </Card> : null}
      {section==="gpus" ? <Card className="overflow-hidden">
        <SectionTitle eyebrow="Compute" title="NVIDIA GPUs" description="Hardware identity, per-node runtime readiness and shared SingleApp claims. Fail-closed when observations are missing." action={<Button size="sm" onClick={()=>void gpuDevices.reload()}>Refresh GPU inventory</Button>} />
        {gpuDevices.error ? <div className="p-5"><ErrorCard label="GPU inventory" error={gpuDevices.error} retry={gpuDevices.reload}/></div> : <DataTable embedded className="rounded-none border-0" loading={gpuDevices.loading} columns={[
          {key:"name",label:"GPU"},{key:"node",label:"Swarm node"},{key:"status",label:"Availability"},{key:"memory",label:"VRAM"},{key:"assignment",label:"Assignment"}
        ]} rows={gpuRows.map((gpu)=>{const node=asRecord(gpu.node);const status=text(gpu.status,"Unavailable");return {
          key:text(gpu.uuid),
          cells:{
            name:<div><strong className="block">{text(gpu.model,"NVIDIA GPU")}</strong><code className="text-xs text-[#718096]">{text(gpu.uuid)}</code></div>,
            node:<div>{text(node.hostname,"Unknown node")}<span className="block text-xs text-[#718096]">{text(node.status,"Unknown")}</span></div>,
            status:<StatusBadge tone={statusTone(status)}>{status}</StatusBadge>,
            memory:formatBytes(gpu.memoryBytes),
            assignment:<div className="space-y-2 text-xs">
              <strong className="block">{gpu.allocatedSingleAppId ? "Assigned · " + text(gpu.allocationState,"allocation recorded") : "Unassigned"}</strong>
              {gpu.allocatedSingleAppId ? <code className="block break-all">{text(gpu.allocatedSingleAppId)}</code> : null}
              <p className="whitespace-normal break-words text-[#526070]">Assignments belong to SingleApp deployment policy. Change or release via supported SingleApp GPU configuration and deployment. A failed observation never revokes allocation.</p>
              <Button size="sm" disabled={Boolean(busy)} onClick={()=>void requestGpuDiagnostics(gpu,false)}>Diagnose GPU</Button>
              {gpu.allocatedSingleAppId ? <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={()=>setGpuRecovery(gpu)}>Recovery options</Button> : null}
            </div>
          }
        }})} empty={<EmptyState title="No verified NVIDIA devices" description="A Swarm agent must successfully verify the NVIDIA runtime and the daemon must advertise matching GPU UUID resources. Existing assignments are not released by observation failures."/>}/>}
      </Card> : null}
      {section==="swarm" ? <Card className="overflow-hidden"><SectionTitle eyebrow="Compute" title="Swarm cluster" description="Current persisted/live platform cluster state." /><div className="p-5">{swarm.error ? <ErrorCard label="Swarm cluster" error={swarm.error} retry={swarm.reload} /> : swarm.loading ? <p className="text-sm text-[#5B6678]">Loading cluster state…</p> : <DetailList columns={3} items={[{ label: "Status", value: <StatusBadge tone={statusTone(swarmState)}>{swarmState}</StatusBadge> },{ label: "Nodes", value: numberOf(valueOf(swarmRow, "nodeCount", "nodes"), 0) },{ label: "Managers", value: numberOf(valueOf(swarmRow, "managerCount", "managers"), 0) },{ label: "Last synchronized", value: formatDate(valueOf(swarmRow, "lastSyncedAt", "updatedAt")) }]} />}</div></Card> : null}
      {section==="storage" ? <Card className="overflow-hidden"><SectionTitle eyebrow="Storage" title="Storage backends" description="Validate and reconcile existing backends. The API does not expose create/update/delete operations here." />{backends.error ? <div className="p-5"><ErrorCard label="Storage backends" error={backends.error} retry={backends.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={backends.loading} columns={[{ key: "name", label: "Backend" },{ key: "status", label: "Status" },{ key: "capacity", label: "Capacity" },{ key: "available", label: "Available" },{ key: "actions", label: "Actions" }]} rows={backendRows.map((row) => { const id = idOf(row); const state = text(valueOf(row, "health", "status"), "Unknown"); return { key: id || text(row.name), cells: { name: <div><strong className="block text-[#172033]">{text(row.name, "Unnamed backend")}</strong><span className="text-xs text-[#718096]">{titleCase(row.type)}</span></div>, status: <div className="flex flex-wrap gap-2"><StatusBadge tone={statusTone(state)}>{state}</StatusBadge>{bool(row.maintenance) ? <StatusBadge tone="warning">Maintenance</StatusBadge> : null}</div>, capacity: formatBytes(row.capacityTotal), available: formatBytes(row.capacityAvailable), actions: id ? <div className="flex flex-wrap gap-2"><Button size="sm" disabled={Boolean(busy)} onClick={() => void run(`Validate ${text(row.name, "backend")}`, `/api/platform/storage-backends/${encodeURIComponent(id)}/validate`, backends.reload)}>Validate</Button><Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => void setStorageMaintenance(row, !bool(row.maintenance))}>{bool(row.maintenance) ? "Exit maintenance" : "Enter maintenance"}</Button></div> : "—" } }; })} empty={<EmptyState title="No storage backends" description="No storage backend is currently returned by the platform API." />} />}</Card> : null}
      {section==="locations" ? <Card className="overflow-hidden"><SectionTitle eyebrow="Locations" title="Remote locations" description="Discovered infrastructure locations. Maintenance state is managed per location by the platform API." />{remotes.error ? <div className="p-5"><ErrorCard label="Remote locations" error={remotes.error} retry={remotes.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={remotes.loading} columns={[{ key: "name", label: "Location" },{ key: "status", label: "Status" },{ key: "type", label: "Type" },{ key: "updated", label: "Last update" },{ key:"actions",label:"Actions" }]} rows={remoteRows.map((row) => ({ key: idOf(row) || text(row.name), cells: { name:<div><strong>{platformRemoteLocationLabel(row)}</strong><code className="block break-all text-xs">{idOf(row)}</code></div>, status: <div><StatusBadge tone={statusTone(valueOf(row, "health", "status"))}>{titleCase(valueOf(row, "health", "status"))}</StatusBadge>{row.maintenance===true?<StatusBadge tone="warning">Maintenance</StatusBadge>:null}</div>, type: titleCase(valueOf(row, "type", "kind")), updated: formatDate(valueOf(row, "lastSyncedAt", "updatedAt")), actions:idOf(row)?<Button size="sm" onClick={()=>void loadLocationDetails(row)}>Details & maintenance</Button>:"—" } }))} empty={<EmptyState title="No remote locations" description="No remote locations are currently registered." />} />}</Card> : null}
    </div>
    <Dialog open={Boolean(selectedRemote)} onClose={closeLocationDetails}
      title={"Remote location: "+platformRemoteLocationLabel(selectedRemote??{})}
      description="Only platform-reported host metadata is shown; maintenance uses the audited operation API."
      actions={<><Button onClick={closeLocationDetails}>Close</Button>
        <Button variant="secondary" disabled={Boolean(busy)||!selectedRemote||!remoteDetails||idOf(remoteDetails)!==idOf(selectedRemote)} onClick={()=>{if(selectedRemote)void changeLocationMaintenance(selectedRemote);}}>
          {remoteDetails?.maintenance===true?"Exit maintenance":"Enter maintenance"}
        </Button></>}>
      <p className="mb-3 text-sm">Maintenance requests create a platform operation. Inspect its ID and final result in Operations; acceptance alone is not completion.</p>
      {remoteDetails?<DetailList columns={2} items={[
        {label:"Location ID",value:text(remoteDetails.id)},
        {label:"Swarm node",value:text(remoteDetails.swarmNodeId,"Unavailable")},
        {label:"Hostname",value:text(remoteDetails.hostname,"Unavailable")},
        {label:"Status",value:text(remoteDetails.status,"Unknown")},
        {label:"Availability",value:text(remoteDetails.availability,"Unknown")},
        {label:"Maintenance",value:remoteDetails.maintenance===true?"Enabled":"Disabled"},
      ]}/>:remoteDetailsError?<ErrorCard label="Location details" error={remoteDetailsError} retry={() => { if (selectedRemote) void loadLocationDetails(selectedRemote); }}/>:<p role="status" className="text-sm">Loading verified location details…</p>}
    </Dialog>
    <Dialog open={Boolean(gpuRecovery)} onClose={()=>setGpuRecovery(undefined)}
      title="GPU assignment recovery"
      description="A GPU assignment must not be removed by editing inventory or bypassing the SingleApp API."
      actions={<><Button onClick={()=>setGpuRecovery(undefined)}>Close</Button>
        <Button variant="secondary" disabled={Boolean(busy)} onClick={()=>{if(gpuRecovery)void requestGpuDiagnostics(gpuRecovery,true);}}>Request safe recovery</Button></>}>
      <Callout tone="warning" title="Preserve active allocations">Safe recovery uses the platform GPU recovery operation with releaseIfUnavailable=false. It never intentionally releases an active SingleApp allocation. To change or release an assigned GPU, edit the owning SingleApp GPU policy and deploy the supported change. Administrative stale-release recovery is not available from this UI.</Callout>
      <p className="mt-3 text-xs">Assigned SingleApp ID: {text(gpuRecovery?.allocatedSingleAppId,"Unknown")}</p>
    </Dialog>
    <Dialog
      open={updateOpen}
      onClose={()=>{if(busy!=="Update ResourcePortal"){setUpdateOpen(false);setUpdateConfirmation("");}}}
      title="Confirm ResourcePortal update"
      description={`Update from v${text(release.data?.currentVersion,"unknown")} to v${text(updateTargetVersion||release.data?.latestVersion,"unknown")}. The API, Worker and Web services will restart during rollout.`}
      danger
      actions={<><Button disabled={busy==="Update ResourcePortal"} onClick={()=>{setUpdateOpen(false);setUpdateConfirmation("");}}>Cancel</Button><Button variant="danger" disabled={busy==="Update ResourcePortal"||!updateTargetVersion||!updateTargetEligible||updateConfirmation!=="AKTUALIZUJ"} onClick={()=>void requestPlatformUpdate()}>{busy==="Update ResourcePortal"?"Starting update…":"Start update"}</Button></>}
    >
      <div className="space-y-4">
        <Callout tone={selectedRollbackAvailable?"info":"warning"} title={selectedRollbackAvailable?"Automatic rollback available":"Automatic rollback is not guaranteed"}>
          {selectedRollbackAvailable
            ?"This release manifest permits installer rollback if rollout health checks fail."
            :rollbackExplanation(selectedRollbackReason ?? (selectedRollbackPolicy ? "policy-disallows-rollback" : undefined))}
        </Callout>
        {updateTargets.length>0?<Field label="Target version" required hint="Only versions whose release manifest certifies this installation can be selected.">
          <Select aria-label="Target update version" value={updateTargetVersion} onChange={(event)=>setUpdateTargetVersion(event.target.value)}>
            {updateTargets.map((target)=><option key={text(target.version)} value={text(target.version)} disabled={target.updateEligible!==true}>{`v${text(target.version)}${target.updateEligible===true?"":" (incompatible)"}`}</option>)}
          </Select>
        </Field>:null}
        <Field label="Type AKTUALIZUJ to confirm" required>
          <TextInput aria-label="Update confirmation" autoComplete="off" value={updateConfirmation} onChange={e=>setUpdateConfirmation(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  </main>;
}

type IdentityForm = { name: string; protocol: "OIDC" | "SAML"; issuer: string; metadataUrl: string; clientId: string; clientSecret: string; enabled: boolean };
const emptyIdentity: IdentityForm = { name: "", protocol: "OIDC", issuer: "", metadataUrl: "", clientId: "", clientSecret: "", enabled: true };

export function PlatformIdentityPage() {
  const providers = useApi<unknown>("/api/platform/identity-providers", []);
  const oauth = useApi<unknown>("/api/platform/oauth-applications", []);
  const identities = useApi<unknown>("/api/platform/service-identities", []);
  const [open, setOpen] = useState(false); const [form, setForm] = useState<IdentityForm>(emptyIdentity); const [busy, setBusy] = useState(false);
  const providerRows = items<Row>(providers.data); const oauthRows = items<Row>(oauth.data); const serviceRows = items<Row>(identities.data);
  async function createProvider(event: FormEvent) { event.preventDefault(); setBusy(true); const body: Row = { name: form.name.trim(), protocol: form.protocol, enabled: form.enabled }; if (form.protocol === "OIDC") Object.assign(body, { issuer: form.issuer.trim(), clientId: form.clientId.trim(), clientSecret: form.clientSecret, scopes: ["openid", "profile", "email"], usePkce: true }); else Object.assign(body, { metadataUrl: form.metadataUrl.trim() }); try { await apiRequest("/api/platform/identity-providers", { method: "POST", body }); await providers.reload(); setOpen(false); setForm(emptyIdentity); toast.success("Identity provider created."); } catch (error) { toast.error(`Identity provider creation failed: ${readableError(error)}`); } finally { setBusy(false); } }
  async function action(label: string, path: string, init: Parameters<typeof apiRequest>[1] = { method: "POST" }) { setBusy(true); try { await apiRequest(path, init); await providers.reload(); toast.success(`${label} completed.`); } catch (error) { toast.error(`${label} failed: ${readableError(error)}`); } finally { setBusy(false); } }
  return <main>
    <PageHeader eyebrow="Platform Admin" title="Identity & access" description="Platform federation and machine identities backed by the real OIDC/SAML, OAuth application and service identity APIs." actions={<Button variant="primary" onClick={() => setOpen(true)}>Add identity provider</Button>} />

    <section className="mt-6 grid gap-4 sm:grid-cols-3" aria-label="Identity summary"><MetricCard label="Identity providers" value={String(providerRows.length)} icon={<UsersIcon />} loading={providers.loading} error={providers.error} /><MetricCard label="OAuth applications" value={String(oauthRows.length)} icon={<KeyIcon />} loading={oauth.loading} error={oauth.error} /><MetricCard label="Service identities" value={String(serviceRows.length)} icon={<LockIcon />} loading={identities.loading} error={identities.error} /></section>
    <div className="mt-6 space-y-6">
      <Card className="overflow-hidden"><SectionTitle eyebrow="Federation" title="Identity providers" description="OIDC and SAML providers configured for platform sign-in." />{providers.error ? <div className="p-5"><ErrorCard label="Identity providers" error={providers.error} retry={providers.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={providers.loading} columns={[{ key: "name", label: "Provider" },{ key: "protocol", label: "Protocol" },{ key: "status", label: "Status" },{ key: "source", label: "Issuer / metadata" },{ key: "actions", label: "Actions" }]} rows={providerRows.map((row) => { const id = idOf(row); const enabled = bool(row.enabled); return { key: id || text(row.name), cells: { name: text(row.name, "Unnamed provider"), protocol: titleCase(row.protocol), status: <StatusBadge tone={enabled ? "success" : "neutral"}>{enabled ? "Enabled" : "Disabled"}</StatusBadge>, source: text(valueOf(row, "issuer", "metadataUrl")), actions: id ? <div className="flex flex-wrap gap-2"><Button size="sm" disabled={busy} onClick={() => void action(enabled ? "Disable identity provider" : "Enable identity provider", `/api/platform/identity-providers/${encodeURIComponent(id)}`, { method: "PATCH", body: { enabled: !enabled } })}>{enabled ? "Disable" : "Enable"}</Button></div> : "—" } }; })} empty={<EmptyState icon={<UsersIcon />} title="No platform identity providers" description="Add an OIDC or SAML provider when external federation is required." />} />}</Card>
      <div className="grid gap-6 xl:grid-cols-2"><Card className="overflow-hidden"><SectionTitle eyebrow="Credentials" title="OAuth applications" />{oauth.error ? <div className="p-5"><ErrorCard label="OAuth applications" error={oauth.error} retry={oauth.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={oauth.loading} columns={[{ key: "name", label: "Application" },{ key: "status", label: "Status" },{ key: "type", label: "Type" }]} rows={oauthRows.map((row) => ({ key: idOf(row) || text(row.name), cells: { name: text(valueOf(row, "displayName", "name"), "Unnamed application"), status: <StatusBadge tone={statusTone(valueOf(row, "status", "enabled"))}>{row.enabled === false ? "Disabled" : titleCase(valueOf(row, "status", "enabled"))}</StatusBadge>, type: titleCase(valueOf(row, "type", "grantType")) } }))} empty={<EmptyState title="No OAuth applications" />} />}</Card><Card className="overflow-hidden"><SectionTitle eyebrow="Credentials" title="Service identities" />{identities.error ? <div className="p-5"><ErrorCard label="Service identities" error={identities.error} retry={identities.reload} /></div> : <DataTable embedded className="rounded-none border-0" loading={identities.loading} columns={[{ key: "name", label: "Identity" },{ key: "status", label: "Status" },{ key: "created", label: "Created" }]} rows={serviceRows.map((row) => ({ key: idOf(row) || text(row.name), cells: { name: text(valueOf(row, "displayName", "name"), "Unnamed identity"), status: <StatusBadge tone={statusTone(valueOf(row, "status", "enabled"))}>{row.enabled === false ? "Disabled" : titleCase(valueOf(row, "status", "enabled"))}</StatusBadge>, created: formatDate(row.createdAt) } }))} empty={<EmptyState title="No service identities" />} />}</Card></div>
    </div>
    <Dialog open={open} onClose={() => setOpen(false)} title="Add identity provider" description="Create a platform-wide federation provider using the backend configuration API." actions={<><Button onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" type="submit" form="identity-provider-form" disabled={busy || !form.name.trim()}>Create identity provider</Button></>}>
      <form id="identity-provider-form" className="space-y-4" onSubmit={(event) => void createProvider(event)}><Field label="Name" required><TextInput aria-label="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field><Field label="Protocol" required><Select aria-label="Protocol" value={form.protocol} onChange={(e) => setForm({ ...form, protocol: e.target.value as "OIDC" | "SAML" })}><option value="OIDC">OIDC</option><option value="SAML">SAML</option></Select></Field>{form.protocol === "OIDC" ? <><Field label="Issuer URL" required><TextInput aria-label="Issuer URL" type="url" value={form.issuer} onChange={(e) => setForm({ ...form, issuer: e.target.value })} /></Field><Field label="Client ID" required><TextInput aria-label="Client ID" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} /></Field><Field label="Client secret" required><TextInput aria-label="Client secret" type="password" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} /></Field></> : <Field label="Metadata URL" required><TextInput aria-label="Metadata URL" type="url" value={form.metadataUrl} onChange={(e) => setForm({ ...form, metadataUrl: e.target.value })} /></Field>}<label className="flex items-center gap-2 text-sm text-[#172033]"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />Enabled</label></form>
    </Dialog>
  </main>;
}

export { PlatformBillingPage } from "./platform-billing";

export function PlatformMaintenancePage() {
  const maintenance = useApi<Row>("/api/platform/maintenance"); const [enabled, setEnabled] = useState(false); const [reason, setReason] = useState(""); const [confirmOpen, setConfirmOpen] = useState(false); const [saving, setSaving] = useState(false);
  useEffect(() => { if (!maintenance.data) return; setEnabled(bool(maintenance.data.enabled)); setReason(text(maintenance.data.reason, "")); }, [maintenance.data]);
  async function save() { setSaving(true); try { await apiRequest("/api/platform/maintenance", { method: "PATCH", body: { enabled, reason: reason.trim() || null } }); await maintenance.reload(); setConfirmOpen(false); toast.success("Maintenance state saved."); } catch (error) { toast.error(`Maintenance update failed: ${readableError(error)}`); } finally { setSaving(false); } }
  if (maintenance.loading && !maintenance.data) return <main><PageHeader eyebrow="Platform Admin" title="Maintenance" description="Control platform maintenance state." /><LoadingCard label="maintenance state" /></main>;
  return <main>
    <PageHeader eyebrow="Platform Admin" title="Maintenance" description="Use the platform maintenance API for deliberate service-wide maintenance windows." />
    {maintenance.error ? <ErrorCard label="Maintenance state" error={maintenance.error} retry={maintenance.reload} /> : null}
    <Card className="mt-6 overflow-hidden"><SectionTitle eyebrow="Configuration" title="Maintenance state" description="Changes can affect workload operations across the platform and require confirmation." /><div className="grid gap-6 p-5 lg:grid-cols-[minmax(0,1fr)_300px]"><form className="space-y-5" onSubmit={(event) => { event.preventDefault(); setConfirmOpen(true); }}><label className="flex items-start gap-3 rounded-lg border border-[#D7E0EC] p-4"><input className="mt-1" aria-label="Enabled" type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /><span><strong className="block text-sm text-[#172033]">Enabled</strong><span className="mt-1 block text-xs text-[#718096]">When enabled, runtime operations may be blocked by platform maintenance rules.</span></span></label><Field label="Reason" hint="Explain why maintenance is enabled or why the state is changing."><Textarea value={reason} onChange={(e) => setReason(e.target.value)} /></Field><Button variant={enabled ? "danger" : "primary"} type="submit">Save</Button></form><div className="min-w-0 bg-[#F8FAFD] p-4"><h3 className="text-sm font-semibold text-[#172033]">Current API state</h3><div className="mt-4"><DetailList columns={1} items={[{ label: "Status", value: <StatusBadge tone={maintenance.data?.enabled ? "warning" : "success"}>{maintenance.data?.enabled ? "Enabled" : "Disabled"}</StatusBadge> },{ label: "Reason", value: text(maintenance.data?.reason, "No reason set") },{ label: "Updated", value: formatDate(valueOf(asRecord(maintenance.data), "updatedAt", "changedAt")) }]} /></div></div></div></Card>
    <Dialog open={confirmOpen} onClose={() => setConfirmOpen(false)} title="Confirm maintenance change" description={enabled ? "Enabling maintenance can block platform runtime operations." : "Disabling maintenance re-opens platform runtime operations."} danger={enabled} actions={<><Button onClick={() => setConfirmOpen(false)}>Cancel</Button><Button variant={enabled ? "danger" : "primary"} disabled={saving} onClick={() => void save()}>Confirm maintenance change</Button></>}><p className="text-sm text-[#5B6678]">New state: <strong className="text-[#172033]">{enabled ? "Enabled" : "Disabled"}</strong>{reason.trim() ? <> — {reason.trim()}</> : null}</p></Dialog>
  </main>;
}