import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, apiRequest } from "./api/client";
import { AuthWorkspaceLayout } from "./components/auth-workspace";
import { CreateResourceWorkspace } from "./components/create-resource";
import { Button, Card, ChevronRightIcon, EmptyState, GridIcon, LockIcon, PlusIcon, ResourcePortalLogo, SearchIcon, StatusBadge, UsersIcon } from "./components/design-system";
import { ErrorState } from "./components/resource";
import { AppShell } from "./components/shell";
import { AuthPage, PublicHealthPage } from "./pages/auth";
import { PlatformPage } from "./pages/platform";
import { InvitationPage } from "./pages/invitation";
import { TenantPage } from "./pages/tenant";
import { AppRoute, parseRoute, tenantHref } from "./router/router";
import { providerLogoutTarget } from "./auth/provider-logout";

type User = { id: string; email?: string; displayName?: string; status?: string };
type Tenant = { id: string; name?: string; displayName?: string; logoDataUrl?: string | null; status?: string };
type AppProps = { initialPath?: string };

function browserPath() { return typeof window === "undefined" ? "/" : window.location.pathname; }
function useRoute(initialPath?: string) { const pathname = initialPath ?? browserPath(); return useMemo(() => parseRoute(pathname), [pathname]); }
function routeAttributes(route: AppRoute) { const attributes: Record<string, string> = { "data-route-kind": route.kind }; if (route.kind === "tenant") { attributes["data-tenant-id"] = route.tenantId; attributes["data-route-section"] = route.section; } else if (route.kind === "platform") attributes["data-route-section"] = route.section; else if (route.kind === "public") attributes["data-route-page"] = route.page; return attributes; }
function routeLoadingText(route: AppRoute) { if (route.kind === "tenant") return `Loading tenant route: ${route.section}…`; if (route.kind === "platform") return `Loading platform route: ${route.section}…`; if (route.kind === "invitation") return "Loading invitation…"; if (route.kind === "tenants") return "Loading tenants…"; if (route.kind === "not-found") return "Loading route…"; return "Loading session…"; }
function tenantList(value: unknown): Tenant[] { const list = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as Record<string, unknown>).items) ? (value as Record<string, unknown>).items as unknown[] : []; return list.filter((item): item is Tenant => !!item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string").map((item) => item as Tenant); }
function signOutBrowser() { void providerLogoutTarget().then((target) => window.location.assign(target)); }
export function tenantInternalName(displayName: string) {
  const normalized = displayName.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-").slice(0, 63).replace(/-+$/g, "");
  return slug || "tenant";
}

function AppLoading({ route, error }: { route: AppRoute; error?: unknown }) {
  return <main {...routeAttributes(route)} className="flex min-h-screen items-center justify-center bg-[#F4F7FB] p-5"><Card className="w-full max-w-md p-6"><ResourcePortalLogo/><h1 className="mt-6 text-xl font-semibold">ResourcePortal</h1><p className="mt-2 text-sm text-[#5B6678]">{error ? "ResourcePortal is restarting, upgrading, or temporarily unreachable. The application will become available after the platform recovers." : routeLoadingText(route)}</p>{error ? <div className="mt-4"><ErrorState error={error}/></div> : null}</Card></main>;
}

function TenantRouteGate({ route, user, tenants, platformAdmin }: {
  route: Extract<AppRoute, { kind: "tenant" }>;
  user: User;
  tenants: Tenant[];
  platformAdmin: boolean;
}) {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ tenantId: string; state: "allowed" | "denied" | "error"; cause?: unknown }>();

  useEffect(() => {
    let active = true;
    const tenantId = route.tenantId;
    setResult(undefined);
    // The tenant list is a navigation hint, not proof of tenant.read access.
    // Verify the protected endpoint before rendering any tenant shell or page.
    void apiRequest(`/api/tenants/${encodeURIComponent(tenantId)}`)
      .then(() => { if (active) setResult({ tenantId, state: "allowed" }); })
      .catch((cause: unknown) => {
        if (!active) return;
        const denied = cause instanceof ApiError && (cause.status === 403 || cause.status === 404);
        setResult({ tenantId, state: denied ? "denied" : "error", cause });
      });
    return () => { active = false; };
  }, [route.tenantId, retry]);

  const state = result?.tenantId === route.tenantId ? result.state : undefined;
  if (!state) return <AppLoading route={route} />;
  if (state === "denied") return <main className="flex min-h-screen items-center justify-center bg-[#F4F7FB] p-5">
    <Card className="w-full max-w-lg p-7">
      <ResourcePortalLogo />
      <h1 className="mt-6 text-2xl font-semibold text-[#172033]">No access to this tenant</h1>
      <p className="mt-3 text-sm leading-6 text-[#5B6678]">Your account does not have permission to view this workspace.</p>
      <a href="/tenants" className="mt-5 inline-block text-sm font-semibold text-[#0F56A7] hover:underline">Choose a tenant</a>
    </Card>
  </main>;
  if (state === "error") return <main className="flex min-h-screen items-center justify-center bg-[#F4F7FB] p-5">
    <Card className="w-full max-w-lg p-7">
      <ResourcePortalLogo />
      <h1 className="mt-6 text-2xl font-semibold text-[#172033]">Unable to verify tenant access</h1>
      <p className="mt-3 text-sm leading-6 text-[#5B6678]">The server or network could not complete the access check. No tenant data has been loaded.</p>
      <div className="mt-5 flex gap-4"><Button onClick={() => setRetry(value => value + 1)}>Retry access check</Button>
        <a href="/tenants" className="self-center text-sm font-semibold text-[#0F56A7] hover:underline">Choose a tenant</a></div>
    </Card>
  </main>;
  return <AppShell user={user} route={route} tenants={tenants} showPlatformAdmin={platformAdmin} onLogout={signOutBrowser}>
    <TenantPage tenantId={route.tenantId} section={route.section} resourceId={route.resourceId} segments={route.segments ?? []} userId={user.id} />
  </AppShell>;
}

export function App({ initialPath }: AppProps = {}) {
  const route = useRoute(initialPath);
  const [user, setUser] = useState<User | null | undefined>();
  const [tenants, setTenants] = useState<Tenant[] | undefined>();
  const [platformAdmin, setPlatformAdmin] = useState(false);
  const [tenantsError, setTenantsError] = useState<unknown>();
  const [tenantsRetry, setTenantsRetry] = useState(0);
  const [sessionError, setSessionError] = useState(false);
  const [sessionRetry, setSessionRetry] = useState(0);
  const sessionAttempt = useRef(0);
  const verifiedUser = useRef<User | null | undefined>(undefined);
  useEffect(() => { verifiedUser.current = user; }, [user]);
  const [upgrade, setUpgrade] = useState<{ updating: boolean; status?: string | null; phase?: string | null; version?: string | null } | null>(null);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void apiRequest<{ updating: boolean; status?: string | null; phase?: string | null; version?: string | null }>("/api/health/upgrade")
        .then((state) => {
          if (!active) return;
          setUpgrade(state);
        })
        .catch(() => { /* Preserve a previously verified upgrade across API restarts. */ });
    };
    const onStart = () => { setUpgrade({ updating: true, phase: "Queued" }); };
    window.addEventListener("rp-upgrade-started", onStart);
    refresh();
    const interval = window.setInterval(refresh, 4000);
    return () => { active = false; window.clearInterval(interval); window.removeEventListener("rp-upgrade-started", onStart); };
  }, []);
  const wasUpdating = useRef(false);
  useEffect(() => {
    const updating = upgrade?.updating === true;
    // After an upgrade/restart the platform is reachable again; re-verify the
    // session immediately instead of waiting for the next backoff attempt.
    if (wasUpdating.current && !updating) {
      sessionAttempt.current = 0;
      setSessionRetry((count) => count + 1);
    }
    wasUpdating.current = updating;
  }, [upgrade?.updating]);
  useEffect(() => {
    if (route.kind === "public" && route.page === "health") return;
    let active = true;
    let timer: number | undefined;
    const verify = async () => {
      try {
        const value = await apiRequest<User>("/api/auth/me");
        if (!active) return;
        sessionAttempt.current = 0;
        setSessionError(false);
        setUser(value);
      } catch (cause) {
        if (!active) return;
        if (cause instanceof ApiError && cause.status === 401) {
          sessionAttempt.current = 0;
          setSessionError(false);
          setUser(null);
          return;
        }
        // A restart, upgrade or short network outage must not strand the tab on
        // the error screen while the session cookie is still valid, so re-check
        // automatically with a capped backoff. An already verified session keeps
        // its content instead of being replaced by the error screen.
        if (!verifiedUser.current) setSessionError(true);
        const delay = Math.min(30_000, 1_000 * 2 ** sessionAttempt.current);
        sessionAttempt.current += 1;
        timer = window.setTimeout(() => setSessionRetry((count) => count + 1), delay);
      }
    };
    void verify();
    const onOnline = () => {
      if (!active) return;
      if (timer) window.clearTimeout(timer);
      sessionAttempt.current = 0;
      setSessionRetry((count) => count + 1);
    };
    window.addEventListener("online", onOnline);
    return () => { active = false; if (timer) window.clearTimeout(timer); window.removeEventListener("online", onOnline); };
  }, [sessionRetry]);
  const reloadTenants = async () => { setTenantsError(undefined); const result = await apiRequest("/api/tenants"); setTenants(tenantList(result)); };
  useEffect(() => { if (user) void reloadTenants().catch(setTenantsError); }, [user, tenantsRetry]);
  useEffect(() => { if (!user || (route.kind !== "tenant" && route.kind !== "platform")) { setPlatformAdmin(false); return; } let active = true; apiRequest("/api/platform/maintenance").then(() => { if (active) setPlatformAdmin(true); }).catch(() => { if (active) setPlatformAdmin(false); }); return () => { active = false; }; }, [user, route.kind]);
  if (upgrade?.updating) return <main role="status" aria-live="polite" className="flex min-h-screen items-center justify-center bg-[#F4F7FB] p-6">
    <Card className="w-full max-w-xl p-8 text-center">
      <div className="mb-6 flex justify-center"><ResourcePortalLogo /></div>
      <div className="mx-auto h-10 w-10 animate-spin rounded-full border-4 border-[#D7E0EC] border-t-[#1769E0]" aria-hidden="true" />
      <h1 className="mt-6 text-2xl font-semibold text-[#172033]">ResourcePortal is updating</h1>
      <p className="mt-3 text-sm leading-6 text-[#5B6678]">The ResourcePortal services are being upgraded. Access to the management UI will return after the update finishes.</p>
      {upgrade.phase ? <p className="mt-3 text-xs font-medium text-[#526070]">Current phase: {upgrade.phase}</p> : null}
      <p className="mt-5 text-xs text-[#718096]">This page automatically checks the platform status. Do not restart the updater or repeat the update.</p>
    </Card>
  </main>;
  if (route.kind === "public" && route.page === "health") return <PublicHealthPage />;
  if (sessionError) return <main role="alert" className="flex min-h-screen items-center justify-center bg-[#F4F7FB] p-5">
    <Card className="w-full max-w-lg p-7">
      <ResourcePortalLogo />
      <h1 className="mt-6 text-2xl font-semibold text-[#172033]">Unable to verify your session</h1>
      <p className="mt-3 text-sm leading-6 text-[#5B6678]">The server or network is unavailable. This does not mean you have been signed out. ResourcePortal keeps reconnecting automatically and restores access as soon as it can.</p>
      <Button className="mt-5" onClick={() => { sessionAttempt.current = 0; setSessionError(false); setSessionRetry((count) => count + 1); }}>Retry session check</Button>
    </Card>
  </main>;
  if (user === undefined) return <AppLoading route={route} />;
  if (!user) { if (route.kind === "invitation") return <InvitationPage token={route.token} user={null} />; const mode = route.kind === "public" && route.page !== "health" ? route.page : "login"; return <AuthPage mode={mode} />; }
  if (route.kind === "invitation") return <InvitationPage token={route.token} user={user} />;
  if (!tenants && tenantsError) return <main role="alert" className="flex min-h-screen items-center justify-center bg-[#F4F7FB] p-5">
    <Card className="w-full max-w-lg p-7">
      <ResourcePortalLogo />
      <h1 className="mt-6 text-2xl font-semibold text-[#172033]">Unable to load your workspaces</h1>
      <p className="mt-3 text-sm leading-6 text-[#5B6678]">The server or network could not retrieve the tenant list. No workspace data has been loaded.</p>
      <div className="mt-4"><ErrorState error={tenantsError} /></div>
      <Button className="mt-5" onClick={() => setTenantsRetry((count) => count + 1)}>Retry loading tenants</Button>
    </Card>
  </main>;
  if (!tenants) return <AppLoading route={route} />;
  if (route.kind === "not-found") return <main className="min-h-screen bg-[#F4F7FB] p-6" {...routeAttributes(route)}><div className="mx-auto max-w-2xl"><ResourcePortalLogo/><h1 className="sr-only">Page not found</h1><Card className="mt-8 p-6"><EmptyState title="Page not found" description="The requested ResourcePortal page does not exist." action={<a className="text-sm font-semibold text-[#0F56A7] hover:underline" href="/tenants">Choose tenant</a>}/></Card></div></main>;
  if (route.kind === "tenants" || route.kind === "public") return <TenantSelector user={user} tenants={tenants} reload={reloadTenants} />;
  if (route.kind === "tenant") return <TenantRouteGate route={route} user={user} tenants={tenants} platformAdmin={platformAdmin} />;
  return <AppShell user={user} route={route} tenants={tenants} showPlatformAdmin={platformAdmin} onLogout={signOutBrowser}><PlatformPage section={route.section} resourceId={route.resourceId} segments={route.segments ?? []} /></AppShell>;
}

function TenantSelector({ user, tenants, reload }: { user: User; tenants: Tenant[]; reload: () => Promise<void> }) {
  const active = useMemo(() => tenants.filter((tenant) => tenant.status === undefined || tenant.status === "Active"), [tenants]);
  const [createOpen, setCreateOpen] = useState(active.length === 0);
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return active;
    return active.filter((tenant) => (tenant.displayName ?? tenant.name ?? tenant.id).toLowerCase().includes(needle));
  }, [active, query]);
  const signOut = signOutBrowser;

  return <AuthWorkspaceLayout
    title="One place for every workspace."
    description="Choose the tenant you want to manage while ResourcePortal keeps each workspace isolated and clear."
    features={[
      { icon: <GridIcon size={15}/>, title: "One clear view", description: "Move between tenant workspaces without losing context." },
      { icon: <LockIcon size={15}/>, title: "Safe tenant isolation", description: "Applications, storage and networking stay scoped to the selected tenant." },
      { icon: <UsersIcon size={15}/>, title: "Access that fits your role", description: "Only workspaces available to the signed-in account are shown." },
    ]}
    headerAction={<a className="whitespace-nowrap text-sm font-medium text-[#526070] hover:text-[#0F56A7] hover:underline" href="/health">System status</a>}
    contentPlacement="top"
    contentWidthClassName="max-w-[800px]"
  >
    <div className="min-w-0">
      <div className="flex min-w-0 flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div className="min-w-0">
          <h1 className="break-words text-[30px] font-semibold tracking-[-.025em] text-[#172033]">Choose a tenant</h1>
          <p className="mt-1 break-words text-sm text-[#5B6678]">Select the workspace you want to manage.</p>
        </div>
        {active.length ? <Button variant="primary" className="max-w-full shrink-0" onClick={() => setCreateOpen(true)}><PlusIcon size={16}/>Create tenant</Button> : null}
      </div>

      {createOpen ? <div className="mt-6 min-w-0"><CreateResourceWorkspace title="Tenants" initialValue={{ displayName: "", description: "", contactEmail: "" }} onCancel={() => setCreateOpen(false)} onCreate={async (body) => { const displayName = String(body.displayName ?? "").trim(); await apiRequest("/api/tenants", { method: "POST", body: { ...body, displayName, name: tenantInternalName(displayName) } }); await reload(); setCreateOpen(false); }} /></div> : active.length ? <>
        <label className="relative mt-7 block min-w-0">
          <span className="sr-only">Search tenants</span>
          <SearchIcon size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#718096]"/>
          <input type="search" aria-label="Search tenants" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search tenants..." className="h-10 w-full min-w-0 rounded-md border border-[#B9C5D6] bg-white pl-10 pr-3 text-sm text-[#172033] outline-none focus:border-[#1769E0] focus:ring-2 focus:ring-[#1769E0]/15"/>
        </label>

        <div className="mt-7 min-w-0">
          <h2 className="text-sm font-semibold text-[#42526B]">Tenants</h2>
          <div className="mt-3 min-w-0 overflow-hidden rounded-lg border border-[#D7E0EC] bg-white">
            {filtered.length ? filtered.map((tenant) => {
              const name = tenant.displayName ?? tenant.name ?? tenant.id;
              return <a className="group flex min-w-0 items-center gap-3 border-b border-[#E1E7F0] px-4 py-4 last:border-b-0 hover:bg-[#F8FAFD] sm:gap-4" key={tenant.id} href={tenantHref(tenant.id, "overview")}>
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#E7F1FF] text-[#1769E0]">{tenant.logoDataUrl ? <img src={tenant.logoDataUrl} alt="" className="h-full w-full rounded-lg object-contain" /> : <GridIcon size={18}/>}</span>
                <div className="min-w-0 flex-1">
                  <strong className="block truncate text-sm text-[#172033]" title={name}>{name}</strong>
                  <div className="mt-1"><StatusBadge tone="success">{tenant.status ?? "Active"}</StatusBadge></div>
                </div>
                <span className="flex shrink-0 items-center gap-1 text-sm font-semibold text-[#0F56A7]"><span className="hidden sm:inline">Open</span><ChevronRightIcon size={16}/></span>
              </a>;
            }) : <div className="px-5 py-8 text-center text-sm text-[#5B6678]">No tenants match your search.</div>}
          </div>
        </div>
      </> : <div className="mt-7 min-w-0"><EmptyState title="No active tenant" description="Create a tenant to establish an isolated workspace for applications, identities, storage and networking." action={<Button variant="primary" onClick={() => setCreateOpen(true)}>Create Tenant</Button>} /></div>}

      <div className="mt-10 flex min-w-0 flex-col justify-between gap-3 border-t border-[#E1E7F0] pt-5 text-sm sm:flex-row sm:items-center">
        <span className="min-w-0 text-[#718096]">Signed in as <strong className="break-all font-medium text-[#42526B]">{user.email ?? user.displayName ?? user.id}</strong></span>
        <Button size="sm" variant="ghost" className="shrink-0" onClick={signOut}>Sign out</Button>
      </div>
    </div>
  </AuthWorkspaceLayout>;
}
