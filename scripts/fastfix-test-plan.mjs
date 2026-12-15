#!/usr/bin/env node
/**
 * Strict, change-scoped validation for patch releases.
 *
 * New executable areas MUST be registered here. Unknown paths fail closed:
 * silently skipping a test for a changed area is not a successful fastfix.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const commands = {
  "capacity-smoke": [["bash", "-n", "scripts/run-capacity-private-cgroup-swarm-smoke.sh"]],
  // GPU changes require real physical Swarm proof in addition to unit tests.
  "gpu-security": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--",
      "src/platform-infrastructure/nvidia-gpu-observation.spec.ts",
      "src/platform-infrastructure/nvidia-gpu-node-probe.spec.ts",
      "src/platform-infrastructure/nvidia-gpu-recovery.spec.ts",
      "src/platform-infrastructure/swarm-gpu-node-probe-router.spec.ts",
      "src/platform-infrastructure/nvidia-gpu-allocation.service.spec.ts",
      "src/internal/nvidia-gpu-swarm-render.spec.ts",
      "src/internal/nvidia-gpu-deployment-validation.spec.ts",
      "src/internal/nvidia-gpu-app-group-teardown.spec.ts",
      "src/app-groups/nvidia-gpu-draft-discard.spec.ts",
      "src/app-groups/nvidia-gpu-deployment-snapshot.spec.ts",
      "src/app-groups/nvidia-gpu-identity-immutable.spec.ts",
      "src/internal/nvidia-gpu-rollout-cleanup.spec.ts",
      "src/internal/nvidia-gpu-release-admission.spec.ts",
      "src/internal/nvidia-gpu-detach-proof.spec.ts",
      "src/internal/nvidia-gpu-release-transfer.spec.ts",
      "src/internal/nvidia-gpu-rollback-ownership.spec.ts",
      "src/internal/runtime-drift-reconciler.spec.ts",
      "src/operations/executors/app-group-delete-operation.executor.spec.ts"],
    ["bash", "-n", "scripts/test-nvidia-gpu-swarm.sh"],
    ["bash", "test/installer/test-gpu-readiness.sh"],
    ["bash", "test/installer/test-gpu-swarm-gate-safety.sh"],
    ["node", "--test", "test/test-release-rollback-policy.test.mjs"],
  ],
  // The container terminal introduces a privileged runtime path through a
  // tenant-scoped API, Swarm agent and interactive browser. Never treat it as
  // a docs-only change or allow a patch release without these regressions.
  "container-terminal": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/terminal", "src/platform-infrastructure/platform-release.service.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/app-group", "src/pages/platform.final-routes.test.tsx"],
  ],
  "upgrade-recovery": [
    ["node", "--test", "test/installer/test-target-upgrade.test.mjs", "test/installer/test-upgrade-preflight.test.mjs", "test/installer/test-upgrade-recovery.test.mjs"],
    ["bash", "-n", "scripts/installer/target-upgrade.sh"],
    ["bash", "-n", "scripts/installer/recovery.sh"],
    ["bash", "-n", "scripts/upgrade-recovery-from-0.2.78.sh"],
  ],
  "billing-correctness": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/billing"],
  ],
  "recovery-safety": [
    ["node", "--check", "test/deployment-recovery-swarm/vm108-smoke.cjs"],
    ["node", "--check", "test/deployment-recovery-swarm/vm108-lease-expiry.cjs"],
    ["node", "--check", "test/deployment-recovery-swarm/vm108-protocol.cjs"],
    ["node", "--check", "test/deployment-recovery-swarm/vm108-dual-lease.cjs"],
    ["node", "--check", "test/deployment-recovery-swarm/vm108-ordinary-orphan.cjs"],
    ["node", "--check", "test/deployment-recovery-swarm/vm108-restoration.cjs"],
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/internal/stack-artifact-fencing.spec.ts", "src/internal/explicit-rollback-completion.spec.ts", "src/internal/deployment-artifact-generation.spec.ts"],
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/disaster-recovery", "src/internal/runtime-drift-reconciler.pagination.spec.ts", "src/internal/stage6-worker-recovery.spec.ts"],
  ],
  "cross-node-storage": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/storage-backends", "src/internal/stack-volume-provisioner.service.spec.ts"],
    ["bash", "test/installer/test-nfs.sh"],
  ],
  "volume-operations": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/volumes", "src/operations/executors/volume-operation.executors.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/volume-operation-tracker.test.ts", "src/pages/tenant-storage-pages.test.tsx"],
  ],
  "reactive-web-state": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/App.test.tsx", "src/components/forms.test.tsx", "src/hooks/use-api.test.tsx", "src/hooks/use-unsaved-form-guard.test.tsx", "src/pages/app-group/app-edit.test.tsx", "src/pages/app-group/application-runtime-fields.test.ts", "src/pages/billing-funding-ui.test.tsx", "src/pages/machine-credential-rotation.test.tsx"],
  ],
  "storage-isolation": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/storage-backends/local-filesystem-storage-adapter.service.spec.ts"],
  ],
  "registry-auth": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/internal/stack-registry-auth.service.spec.ts", "src/internal/stack-apply.service.spec.ts", "src/internal/deployment-registry-isolation.spec.ts", "src/internal/isolated-docker-context.spec.ts"],
  ],
  "deployment-rollout": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--",
      "src/internal/stack-rollout.service.spec.ts",
      "src/internal/deployment-mount-paths.spec.ts",
      "src/internal/stack-runtime-observed.spec.ts"],
  ],
  "volume-safety": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/volumes/stage7-volume-lifecycle.spec.ts", "src/volumes/deployed-volume-reference.spec.ts", "src/volumes/stage14-volume-backend.spec.ts", "src/app-groups/volume-attachment-race.spec.ts"],
  ],
  "quota-security": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "scripts/capacity-legacy-label-migration.spec.ts"],
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/app-groups/app-group-manifest.spec.ts", "src/app-groups/app-group-manifest.service.spec.ts", "src/app-groups/cpu-quota-validation.spec.ts", "src/app-groups/stage11-quota-drift.spec.ts", "src/capacity", "src/internal/deployment-cpu-validation.spec.ts", "src/app-groups/stage15-runtime-capacity.spec.ts"],
  ],
  "registry-validation": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/registries/registries.service.spec.ts", "src/registries/registry-ping.spec.ts"],
  ],
  "security": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/auth", "src/security", "src/mcp"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/security"],
  ],
  "tenant-access": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/tenants", "src/auth/github-security-regressions.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/tenant.final-routes.test.tsx"],
  ],
  "resource-bot": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/resource-bot"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/platform-resource-bot.test.tsx", "src/components/stored-secret-input.test.tsx"],
  ],
  "operations": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/operations"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/tenant.final-routes.test.tsx", "src/pages/tenant-activity-pages.test.tsx"],
  ],
  "observability": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/observability"],
  ],
  "egress": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/network-egress"],
  ],
  // #437: prove TLS Host/SNI and certificate verification over the
  // private API -> Traefik route while public issuer DNS is unavailable.
  // Build the actual API transport first: the fixture imports its shipped JS.
  "oidc-private-tls": [
    ["npm", "run", "build", "--workspace", "@resource-portal/api"],
    ["bash", "test/installer/test-oidc-private-tls.sh"],
    ["npm", "--workspace", "@resource-portal/api", "test", "--",
      "src/auth/oidc-issuer-transport.spec.ts", "src/health/health.controller.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/auth.test.tsx"],
  ],
  // The provider update and real OAuth fixtures are one release security
  // boundary. The isolated live jobs execute the TS/Compose scenarios; these
  // targeted commands also validate the DCR audit and browser error redaction.
  "sso-live": [
    ["node", "--test", "test/test-sandbox-dcr-audit.test.mjs", "test/tenant-oidc-login-v2/fail-safe-error.test.cjs"],
    ["node", "--check", "scripts/audit-sandbox-dcr-orphans.mjs"],
    ["node", "--check", "scripts/run-mcp-resource-oauth-postgres-e2e.cjs"],
    ["node", "--check", "scripts/tenant-oidc-login-v2-proxy.cjs"],
    ["node", "--check", "test/tenant-oidc-login-v2/consent-e2e.cjs"],
    ["node", "--check", "test/tenant-oidc-login-v2/smoke.cjs"],
    ["bash", "-n", "scripts/run-tenant-oidc-login-v2-e2e.sh"],
  ],
  "identity": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/identity-providers", "src/tenant-oidc", "src/oauth-applications/redirect-uri.spec.ts", "src/oauth-applications/tenant-oauth-project.spec.ts", "src/auth/github-security-regressions.spec.ts", "src/auth/native-only-login.spec.ts", "src/service-identities", "src/app-consumers"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/tenant-identity-sso.test.tsx", "src/pages/tenant-access-pages.test.tsx"],
    ["node", "--check", "packages/resourceportal-api/scripts/tenant-oidc-live-preflight.mjs"],
    ["bash", "-n", "scripts/run-tenant-oidc-https-e2e.sh"],
  ],
  "web-response-headers": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "production-ui.test.mjs", "proxy-target.test.mjs"],
    ["node", "--check", "packages/resourceportal-web/server.mjs"],
  ],
  "web-proxy": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "proxy-target.test.mjs"],
    ["node", "--check", "packages/resourceportal-web/server.mjs"],
  ],
  "runtime-config": [
    ["docker", "compose", "-f", "docker-compose.yml", "config", "--no-interpolate"],
  ],
  "networking": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--",
      "src/networking", "src/internal/v020-placement-networking.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/device-vpn-panel.test.tsx", "src/pages/tenant-networking.test.tsx", "src/pages/remote-lan-attachments-panel.test.tsx"],
    ["bash", "test/installer/test-host-runtime.sh"],
    ["python3", "test/installer/test-remote-lan-gate-agent.py"],
    ["python3", "test/installer/test-remote-lan-dhcp.py"],
    ["bash", "-n", "scripts/run-remote-lan-gateway-sysctl-swarm-smoke.sh"],
    ["python3", "-m", "unittest", "discover", "-s", "test", "-p", "test_gate*.py", "-v"],
    ["python3", "-m", "unittest", "discover", "-s", "test", "-p", "test_remote_lan_lease_soak.py", "-v"],
    ["bash", "-n", "scripts/run-remote-lan-real-controlplane-fault.sh"],
    ["python3", "-m", "unittest", "discover", "-s", "test", "-p", "test_real_controlplane_fault_guard.py", "-v"],
  ],
  "web-console": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/device-vpn-panel.test.tsx", "src/pages/tenant-networking.test.tsx", "src/pages/help.test.tsx"],
  ],
  "worker": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/observability/worker-runtime-observability.service.spec.ts",  "src/worker-startup-resync.spec.ts", "src/worker-one-shot-schedulers.spec.ts",
      "src/worker-reconcile-lane.spec.ts", "src/volumes/volume-usage-reconciler.service.spec.ts",
      "src/networking/device-vpn-runtime-reconciler.service.spec.ts"],
  ],
  "schema": [
    ["npm", "--workspace", "@resource-portal/api", "exec", "--", "prisma", "validate", "--schema", "prisma/schema.prisma"],
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/networking/device-vpn-migration.spec.ts"],
  ],
  "sdk": [["npm", "--workspace", "@resource-portal/sdk", "test"]],
  "cli": [["npm", "run", "test:cli-release"]],
  "help": [
    ["npm", "--workspace", "@resource-portal/help", "run", "build"],
    ["npm", "--workspace", "@resource-portal/help", "test"],
  ],
  "installer": [
    ["bash", "test/installer/test-host-runtime.sh"],
    ["bash", "test/installer/test-diagnostics.sh"],
    ["bash", "test/installer/test-core.sh"],
    ["bash", "test/installer/test-v020-placement-networking.sh"],
    ["bash", "test/installer/test-zitadel-management.sh"],
    ["bash", "test/installer/test-app-consumer-actions.sh"],
    ["bash", "test/installer/test-app-consumer-auto-lifecycle.sh"],
    ["bash", "test/installer/test-app-consumer-real-signer.sh"],
    ["bash", "test/installer/test-app-consumer-upgrade-lifecycle.sh"],
    ["node", "--test", "test/installer/test-zitadel-admin-readiness.test.mjs"],
  ],
  // Previously covered by full real-Swarm and application CI. These individual
  // fixtures now also have explicit regression checks in patch releases.
  "release-fixtures": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/config/production-auth-entrypoints.spec.ts", "src/tenants"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "deployment-entrypoints.test.mjs", "final-ui-e2e-contract.test.mjs", "src/pages/quota-payload.test.ts"],
    ["npm", "--workspace", "@resource-portal/sdk", "test"],
    ["node", "--check", "scripts/run-stage20-real-swarm-web-e2e.mjs"],
    ["bash", "test/installer/test-workflows.sh"],
    ["bash", "test/installer/test-core.sh"],
  ],
  "swarm-smoke-fixtures": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "scripts/privileged-smoke-worker.spec.ts"],
  ],
  "dependency": [["npm", "audit", "--audit-level=high"]],
  "workflow": [
    ["node", "--test", "test/fastfix-test-plan.test.mjs", "test/release-validation-mode.test.mjs", "test/test-catalog.test.mjs", "test/test-suite-registry.test.mjs", "test/test-selection.test.mjs", "test/test-workflow-gates.test.mjs", "test/test-release-review-recheck.test.mjs"],
    ["node", "scripts/test-catalog.mjs"],
    ["bash", "-n", "scripts/run-device-vpn-dataplane-smoke.sh"],
  ],
  "mcp-oauth": [
    ["npm", "run", "test:fastfix:mcp-oauth"],
    ["node", "--check", "scripts/run-mcp-oauth-consent-browser-e2e.mjs"],
  ],
  "domains": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/domains/domains.service.spec.ts", "src/domains/domains-certificate-diagnostics.spec.ts", "src/domains/domains-certificate-controller.spec.ts", "src/domains/domain-publication.spec.ts", "src/internal/deployment-domain-ownership.spec.ts", "src/internal/deployment-tls-recovery.spec.ts", "src/internal/deployment-stopped-resource-domain.spec.ts", "src/internal/traefik-routing.spec.ts", "src/internal/stack-runtime-traefik.spec.ts", "src/internal/ingress-reconciler.service.spec.ts", "src/internal/domain-certificate-reconciler.service.spec.ts", "src/internal/traefik-certificate-observer.service.spec.ts", "src/operations/executors/domain-operation.executors.spec.ts", "src/platform-dns/cloudflare-tenant-oauth.service.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/tenant-storage-pages.test.tsx", "src/pages/tenant-domain-tls-recovery.test.tsx", "src/pages/app-group/domain-preflight.test.tsx", "src/pages/section12-domain-workspaces.test.tsx"],
  ],
  "applications": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/app-groups/stage4-singleapp.spec.ts", "src/app-groups/sensitive-runtime-config.spec.ts", "src/app-groups/app-groups.view.spec.ts", "src/app-groups/single-app-logs.service.spec.ts", "src/app-groups/single-app-restart-dedup.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/app-group/app-detail.test.tsx", "src/pages/app-group/create-app-wizard.test.tsx"],
  ],
  // #399 §15: every changed app resource list and platform form must run its
  // exact RTL regression; unknown neighboring files remain fail-closed.
  "section15-form-reliability": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--",
      "src/pages/app-group/apps.test.tsx",
      "src/pages/app-group/config.test.tsx",
      "src/pages/platform-dns.test.tsx",
      "src/pages/platform-settings.test.tsx"],
  ],
  "tenant-ux-patch": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--",
      "src/pages/applications.test.tsx", "src/pages/app-group/overview.test.tsx", "src/pages/app-group/route.test.tsx",
      "src/pages/app-group/create-app-wizard.test.tsx", "src/pages/app-group/app-detail.test.tsx",
      "src/pages/app-group/networking.test.tsx", "src/pages/app-group/config-code-preview.test.tsx", "src/pages/tenant-access-pages.test.tsx",
      "src/components/status-tone.test.tsx", "src/pages/app-group/activity-scope.test.ts", "src/pages/app-group/activity.test.tsx",
      "src/pages/tenant-access-management.test.tsx", "src/pages/tenant-group-details.test.tsx", "src/pages/tenant-invitations-error.test.tsx",
      "src/pages/tenant-dashboard.test.tsx", "src/pages/tenant-settings.test.tsx",
      "src/pages/tenant-billing-history.test.tsx", "src/lib/date-display.test.ts",
      "src/pages/tenant-storage-pages.test.tsx", "src/pages/tenant-operation-fixes.test.tsx",
      "src/pages/tenant-branding.test.tsx", "src/pages/domain-assignment.test.tsx",
      "src/pages/network-status-display.test.ts", "src/lib/billing-display.test.ts",
      "src/components/billing-usage-clarity.test.ts",
      "src/lib/compute-estimate.test.ts", "src/lib/role-capabilities.test.ts",
      // Dialog, nested focus and aria-live notifications belong to this
      // profile for *every* change to Dialog, ToastViewport or their tests.
      "src/components/design-system/confirm-action.test.tsx"],
  ],
  "bug-reports": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/bug-reports/bug-reports.service.spec.ts", "src/mcp/admin-mcp-protocol.service.spec.ts"],
    // Screenshot file-input reset is a Web behavior and requires its own RTL proof.
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/components/bug-report-dialog.test.tsx"],
  ],
  "platform-admin-ui": [
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/platform.final-routes.test.tsx", "src/pages/platform-security-ops.test.tsx", "src/pages/platform-network-egress.test.tsx", "src/pages/platform-infrastructure-operations.test.tsx", "src/pages/quota-payload.test.ts"],
  ],
  "platform-release": [
    ["npm", "--workspace", "@resource-portal/api", "test", "--", "src/platform-infrastructure/platform-release.service.spec.ts", "src/operations/executors/platform-release-update-operation.executor.spec.ts"],
    ["npm", "--workspace", "@resource-portal/web", "test", "--", "src/pages/platform.final-routes.test.tsx"],
    ["bash", "test/installer/test-releases.sh"],
    ["bash", "test/installer/test-control-plane.sh"],
    ["bash", "test/installer/test-packaging.sh"],
    ["bash", "test/installer/test-v020-placement-networking.sh"],
    ["bash", "test/installer/test-zitadel-management.sh"],
    ["node", "--test", "test/installer/test-zitadel-admin-readiness.test.mjs"],
    ["node", "--test", "test/test-release-rollback-policy.test.mjs", "test/test-upgrade-database-rollback.test.mjs"],
  ],
};

const classifiers = [
  // Explicit paths only: new SSO test surfaces must not evade real provider,
  // federation, installer or Swarm checks (including on merge_group).
  [/^packages\/resourceportal-api\/scripts\/tenant-oidc-(?:device-project-grants|device-unapproved|totp|invitation-browser)-e2e\.ts$/, ["identity", "security", "workflow", "sso-live"]],
  [/^scripts\/(?:audit-sandbox-dcr-orphans\.mjs|run-mcp-resource-oauth-postgres-e2e\.cjs)$/, ["identity", "security", "mcp-oauth", "workflow", "sso-live"]],
  [/^scripts\/(?:run-tenant-oidc-login-v2-e2e\.sh|tenant-oidc-login-v2-proxy\.cjs)$/, ["identity", "security", "workflow", "sso-live"]],
  [/^test\/federation\/(?:docker-compose\.yml|zitadel-init-steps\.yaml|zitadel-config\.yaml)$/, ["identity", "security", "workflow", "sso-live"]],
  [/^test\/tenant-oidc-login-v2\/(?:consent-e2e\.cjs|docker-compose\.yml|fail-safe-error(?:\.test)?\.cjs|smoke\.cjs)$/, ["identity", "security", "workflow", "sso-live"]],
  [/^test\/test-sandbox-dcr-audit\.test\.mjs$/, ["identity", "security", "mcp-oauth", "workflow", "sso-live"]],
  [/^\.github\/workflows\/tenant-oidc-(?:live|login-v2)\.yml$/, ["identity", "security", "workflow", "sso-live"]],
  // #437 private-issuer connection is a new security boundary. These files
  // must not silently drop out of deterministic patch checks.
  [/^packages\/resourceportal-api\/src\/auth\/oidc-issuer-transport(?:\.spec)?\.ts$/, ["oidc-private-tls", "identity", "security"]],
  [/^packages\/resourceportal-web\/src\/pages\/auth(?:\.test)?\.tsx$/, ["oidc-private-tls", "identity", "security"]],
  [/^test\/installer\/(?:oidc-private-tls-smoke\.cjs|test-oidc-private-tls\.sh)$/, ["oidc-private-tls", "installer", "identity", "security", "platform-release"]],
  [/^test\/installer\/test-zitadel-transient-management\.sh$/, ["installer", "identity", "security", "platform-release"]],
  [/^test\/installer\/test-acme-resilience\.sh$/, ["identity", "installer", "platform-release", "security"]],
  // Capacity admission and tenant quota share a scheduler/resource-limit contract.
  // Do not let either implementation or new regression fixtures evade patch CI.
  // Capacity sampling is a runtime cgroup/Swarm contract, not just a unit-test surface.
  [/^packages\/resourceportal-api\/src\/capacity\/.*\.ts$/, ["capacity-smoke", "quota-security", "swarm-smoke-fixtures"]],
  [/^packages\/resourceportal-api\/scripts\/capacity-legacy-label-migration(?:\.spec)?\.ts$/, ["capacity-smoke", "quota-security", "deployment-rollout", "swarm-smoke-fixtures"]],
  [/^packages\/resourceportal-api\/scripts\/zitadel-mcp-startup-retry(?:\.spec)?\.ts$/, ["identity", "installer", "security"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/stage11-(?:app-groups\.service|quota-drift\.spec)\.ts$/, ["quota-security", "applications"]],

  [/^packages\/resourceportal-api\/src\/app-groups\/nvidia-gpu-(?:draft-discard(?:\.spec)?|deployment-snapshot\.spec)\.ts$/, ["gpu-security", "applications"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/nvidia-gpu-identity-immutable\.spec\.ts$/, ["gpu-security", "applications"]],
  [/^packages\/resourceportal-api\/src\/internal\/nvidia-gpu-(?:rollout-cleanup|release-admission|rollback-ownership|detach-proof|release-transfer)\.spec\.ts$/, ["gpu-security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/stack-rollout\.service\.ts$/, ["gpu-security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/explicit-rollback-completion\.spec\.ts$/, ["gpu-security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/deployment-artifact-generation\.spec\.ts$/, ["recovery-safety", "deployment-rollout"]],

  [/^packages\/resourceportal-api\/src\/platform-infrastructure\/(?:nvidia-gpu-|swarm-gpu-node-probe-router)/, ["gpu-security", "platform-release"]],
  // GPU recovery touches worker observation, admin authorization and the
  // global Swarm reservation fence; all paths require real GPU security gates.
  [/^packages\/resourceportal-api\/src\/platform-infrastructure\/(?:docker-swarm-infrastructure\.service|swarm-infrastructure\.service|platform-infrastructure\.(?:module|controller))\.ts$/, ["gpu-security", "platform-release", "worker"]],
  [/^packages\/resourceportal-api\/src\/operations\/executors\/infrastructure-operation\.executor\.ts$/, ["gpu-security", "operations", "platform-release"]],
  [/^packages\/resourceportal-api\/src\/operations\/operation\.types\.ts$/, ["gpu-security", "operations", "worker"]],
  [/^packages\/resourceportal-api\/src\/internal\/runtime-drift-reconciler\.spec\.ts$/, ["gpu-security", "deployment-rollout", "worker"]],

  [/^packages\/resourceportal-api\/src\/internal\/nvidia-gpu-(?:swarm-render|deployment-validation)\.spec\.ts$/, ["gpu-security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/nvidia-gpu-app-group-teardown\.spec\.ts$/, ["gpu-security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/dto\/allocate-gpu\.dto\.ts$/, ["gpu-security", "applications"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-gpu-permissions\.test\.tsx$/, ["gpu-security", "platform-admin-ui"]],
  [/^scripts\/test-nvidia-gpu-swarm\.sh$/, ["gpu-security", "workflow"]],
  [/^packages\/resourceportal-api\/scripts\/render-nvidia-gpu-stack-fixture\.ts$/, ["gpu-security", "workflow"]],
  [/^scripts\/run-real-swarm-smoke\.sh$/, ["gpu-security", "platform-release", "workflow"]],
  [/^scripts\/run-terminal-encrypted-swarm-smoke\.sh$/, ["container-terminal", "platform-release", "workflow"]],
  [/^scripts\/run-capacity-private-cgroup-swarm-smoke\.sh$/, ["capacity-smoke", "swarm-smoke-fixtures", "workflow"]],
  [/^test\/installer\/test-gpu-readiness\.sh$/, ["gpu-security", "installer"]],
  [/^test\/installer\/test-gpu-swarm-gate-safety\.sh$/, ["gpu-security", "installer"]],
  [/^packages\/resourceportal-api\/src\/internal\/stack-runtime\.service\.ts$/, ["gpu-security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/stack-runtime-observed\.spec\.ts$/, ["recovery-safety", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/operations\/executors\/app-group-delete-operation\.executor(?:\.spec)?\.ts$/, ["gpu-security", "operations"]],

  // The HTTP entrypoint owns rate limiting and the global security/CSRF
  // pipeline; changes must exercise the actual terminal, security and
  // release-critical worker regression suites before any patch publication.
  [/^packages\/resourceportal-api\/src\/main\.ts$/, ["container-terminal", "security", "worker", "platform-release"]],
  // All new executable terminal code and its tests must be release-gated.
  [/^packages\/resourceportal-api\/src\/terminal\/.*\.ts$/, ["container-terminal", "security", "worker"]],
  [/^packages\/resourceportal-api\/scripts\/smoke-container-terminal\.ts$/, ["container-terminal", "platform-release", "workflow"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/application-terminal\.tsx$/, ["container-terminal", "tenant-ux-patch", "applications"]],
  // SingleApp restart uses the app admission lock, leased worker operations and
  // Swarm runtime convergence. Register both implementation and regression files;
  // do not let Fast Fix skip the real operations and application suites.
  [/^packages\/resourceportal-api\/src\/app-groups\/(?:app-group-runtime-operations\.service|single-app-restart-dedup\.spec|stage15-runtime-capacity\.spec)\.ts$/, ["applications", "operations", "worker"]],
  [/^packages\/resourceportal-api\/src\/operations\/executors\/runtime-operation\.executor(?:\.spec)?\.ts$/, ["operations", "worker"]],
  [/^packages\/resourceportal-api\/src\/operations\/(?:operations-worker\.service(?:\.spec)?|operations\.service|operation-retry)\.ts$/, ["operations", "worker"]],
  // LAN Attachment retirements affect durable topology operations and the tenant
  // form/panel surface. Never leave these changes outside Fast Fix selection.
  [/^packages\/resourceportal-api\/src\/operations\/executors\/network-topology-operation\.executor(?:\.spec)?\.ts$/, ["networking", "operations", "platform-release"]],
  [/^packages\/resourceportal-web\/src\/pages\/networking-form-validation(?:\.test)?\.ts$/, ["web-console", "networking"]],
  [/^packages\/resourceportal-web\/src\/pages\/remote-lan-attachments-panel(?:\.test)?\.tsx$/, ["web-console", "networking"]],
  // #430 Prisma expand/backfill migration fixtures are executable identity and
  // rollback security contracts, not unclassified fast-fix collateral.
  // The independent IAM PostgreSQL 16 snapshot-restore Actions gate must also
  // pass; these profiles KEEP the full identity/security/release smoke gates.
  [/^test\/iam430\/(?:legacy-fixture\.sql|legacy-upgrade-restore\.sh)$/, ["identity", "security", "schema", "upgrade-recovery", "platform-release", "workflow"]],
  // #430 Invitation enrollment is an OAuth security boundary: both the
  // unauthenticated UI entry and its test must run IAM, tenant access and
  // security regressions, rather than falling through a generic Web class.
  [/^packages\/resourceportal-web\/src\/pages\/invitation(?:\.test)?\.tsx$/, ["identity", "security", "tenant-access", "tenant-ux-patch"]],
  // App Consumer OAuth entitlements (#398) must execute exact-client grant,
  // tenant isolation, signed Actions V2 and startup fail-closed regression.
  // These paths cannot be treated as generic UI when introduced by a schema
  // migration: the DB restore release gate still blocks an unsafe release.
  // Creation-form hydration can reset an administrator's edits between
  // validation and submit; always run actual Web state and tenant UI tests.
  [/^packages\/resourceportal-web\/src\/components\/forms(?:\.test)?\.tsx$/, ["reactive-web-state", "tenant-ux-patch"]],
  // Global ZITADEL pre-token enrollment and signing-secret Swarm manifests
  // are identity- and release-critical, including dedicated installer tests.
  [/^test\/installer\/test-app-consumer-actions\.sh$/, ["identity", "installer", "security", "platform-release"]],
  [/^test\/installer\/test-app-consumer-auto-lifecycle\.sh$/, ["identity", "installer", "security", "platform-release", "upgrade-recovery"]],
  [/^test\/installer\/test-app-consumer-real-signer\.sh$/, ["identity", "installer", "security", "platform-release", "upgrade-recovery"]],
  [/^test\/installer\/test-app-consumer-upgrade-lifecycle\.sh$/, ["identity", "installer", "security", "platform-release", "upgrade-recovery"]],
  [/^test\/installer\/test-invitation-oidc-upgrade\.sh$/, ["identity", "installer", "security", "platform-release", "upgrade-recovery"]],
  [/^scripts\/installer\/app-consumer-actions\.sh$/, ["identity", "installer", "security", "platform-release", "upgrade-recovery"]],
  // Global issuer pre-token callback and two-database rollback safety:
  // upgrade.sh affects tenant authentication, not only installer plumbing.
  // Source-stack consistency must be covered by upgrade failure recovery,
  // identity, security and the real published-image rollback gate.
  [/^scripts\/release-review-gate\.mjs$/, ["identity", "security", "platform-release"]],
  [/^scripts\/release-review-recheck\.mjs$/, ["identity", "security", "platform-release", "workflow"]],
  [/^test\/test-release-review-recheck\.test\.mjs$/, ["identity", "security", "platform-release", "workflow"]],
  [/^test\/test-release-review-gate\.test\.mjs$/, ["identity", "security", "platform-release"]],
  [/^scripts\/installer\/upgrade\.sh$/, ["identity", "installer", "platform-release", "security", "upgrade-recovery"]],
  [/^scripts\/installer\/control-plane\.sh$/, ["identity", "installer", "networking", "platform-release", "security"]],
  [/^scripts\/installer\/(?:identity|secrets|config|swarm)\.sh$/, ["identity", "installer", "platform-release", "security"]],
  [/^config\/production\/stack\.yml\.tpl$/, ["identity", "installer", "networking", "platform-release", "security", "oidc-private-tls"]],
  [/^packages\/resourceportal-api\/src\/app-consumers\/.*\.ts$/, ["identity", "security", "tenant-access", "schema", "mcp-oauth"]],
  [/^packages\/resourceportal-api\/src\/config\/env\.validation(?:\.spec)?\.ts$/, ["identity", "security"]],
  // Signed ZITADEL webhook secrets loaded from *_FILE are authentication
  // boundaries. Changes to the allow-list or its regression fixture require
  // identity and API security coverage, never a generic unclassified skip.
  [/^packages\/resourceportal-api\/src\/config\/secret-file-loader(?:\.spec)?\.ts$/, ["identity", "security"]],
  // Tenant IdP, OIDC clients and login migration are identity/security-critical.
  // Explicitly classify every new surface, including new tests and the API
  // package manifest, so patch selection cannot silently omit these gates.
  // Reconciliation and its periodic safety monitor can grant or revoke
  // shared ZITADEL project roles; require security regressions as well as
  // identity coverage even if no App Consumer source file is touched.
  [/^packages\/resourceportal-api\/src\/tenant-oidc\/tenant-oidc(?:-auto-rollout)?\.service(?:\.spec)?\.ts$/, ["identity", "security"]],
  [/^packages\/resourceportal-api\/src\/tenant-oidc\//, ["identity"]],
  [/^packages\/resourceportal-api\/src\/oauth-applications\//, ["identity"]],
  [/^packages\/resourceportal-api\/src\/api\.module\.ts$/, ["identity"]],
  // Installer-facing tenant OIDC health readiness is identity and release-critical.
  [/^packages\/resourceportal-api\/src\/health\/health\.(?:controller(?:\.spec)?|module)\.ts$/, ["identity", "platform-release"]],
  [/^packages\/resourceportal-api\/package\.json$/, ["identity", "workflow"]],
  // Production TypeScript build config changes require identity and workflow
  // regression coverage; release readiness separately runs the full API build.
  [/^packages\/resourceportal-api\/tsconfig\.build\.json$/, ["identity", "workflow"]],
  [/^packages\/resourceportal-api\/scripts\/tenant-oidc-live-preflight\.mjs$/, ["identity"]],
  [/^packages\/resourceportal-api\/scripts\/tenant-oidc-(?:live|browser)-e2e\.ts$/, ["identity"]],
  [/^packages\/resourceportal-api\/scripts\/tenant-oidc-actions-v2-proof(?:\.spec)?\.ts$/, ["identity", "security"]],
  [/^scripts\/run-tenant-oidc-https-e2e\.sh$/, ["identity", "workflow"]],
  [/^test\/tenant-oidc\/.*\.ya?ml$/, ["identity", "workflow"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-identity-sso(?:\.test)?\.tsx$/, ["identity"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-identity-pages\.tsx$/, ["identity"]],
  // Shared App Group runtime blockers feed both standard views and topology;
  // changes must run application AND networking regressions in Fast Fix.
  [/^packages\/resourceportal-api\/src\/app-groups\/app-groups\.view\.ts$/, ["applications", "networking"]],
  // #399 §14: tenant-private billing drill-down and date/units formatting
  // must execute both the API's billing/RBAC regressions and actual Web RTL.
  [/^packages\/resourceportal-web\/src\/pages\/tenant-billing-history(?:\.test)?\.tsx$/, ["billing-correctness", "tenant-ux-patch", "security", "resource-bot"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-billing\.tsx$/, ["billing-correctness", "platform-admin-ui", "security", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-resources\.tsx$/, ["billing-correctness", "reactive-web-state", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/lib\/date-display(?:\.test)?\.ts$/, ["tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/components\/design-system\/forms\.tsx$/, ["reactive-web-state", "tenant-ux-patch", "security"]],
  [/^packages\/resourceportal-web\/src\/hooks\/use-unsaved-form-guard(?:\.test)?\.tsx?$/, ["reactive-web-state", "tenant-ux-patch", "security"]],
  [/^packages\/resourceportal-web\/src\/hooks\/use-api\.ts$/, ["reactive-web-state", "tenant-ux-patch"]],
  // Explicit coverage for the tenant usability patch: new files must not
  // silently bypass fast-fix validation on non-milestone releases.
  [/^packages\/resourceportal-api\/src\/billing\/(?:billing\.service|tenant-estimate-rates\.spec)\.ts$/, ["billing-correctness"]],
  [/^packages\/resourceportal-api\/src\/billing\/billing-voucher-codes\.spec\.ts$/, ["billing-correctness"]],
  [/^packages\/resourceportal-web\/src\/(?:App\.tsx|components\/billing-usage-charts\.tsx)$/, ["tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/lib\/(?:billing-display|compute-estimate|role-capabilities)(?:\.test)?\.ts$/, ["tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/(?:applications|tenant-dashboard|tenant-branding|tenant-operation-fixes|domain-assignment|network-status-display)(?:\.test)?\.tsx?$/, ["tenant-ux-patch"]],
  // Tenant volume reads and detailed attachments exercise the actual backend
  // volume suite as well as the tenant storage component regression.
  [/^packages\/resourceportal-api\/src\/volumes\/volume-read\.service(?:\.spec)?\.ts$/, ["volume-operations"]],
  // New syntax-aware config preview and MCP catalog safeguards must never
  // silently skip frontend regression checks on fast-fix releases.
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/(?:config|config-code-preview\.test)\.tsx$/, ["tenant-ux-patch"]],
  // #399 §15: strict explicit paths and exact RTL checks for list/config and
  // platform DNS/SMTP fields. Keep unregistered variants fail-closed.
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/(?:apps|config)(?:\.test)?\.tsx$/, ["section15-form-reliability", "tenant-ux-patch", "applications"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-(?:dns|settings)(?:\.test)?\.tsx$/, ["section15-form-reliability", "platform-admin-ui", "security"]],
  // Issue #399 follow-up: workspace navigation, search, deployment monitoring
  // and its new regression fixtures must participate in Fast Fix selection.
  [/^packages\/resourceportal-web\/src\/components\/shell\.test\.tsx$/, ["tenant-ux-patch", "tenant-access", "security"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/deployments(?:\.test)?\.tsx$/, ["applications", "operations", "tenant-ux-patch"]],
  // #399 §13 App Group overview distinguishes intentional stop, health, sync, draft and shared attention.
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/overview(?:\.test)?\.tsx$/, ["applications", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-usability\.test\.tsx$/, ["platform-admin-ui", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-infrastructure-operations\.test\.tsx$/, ["platform-admin-ui", "platform-release"]],
  // Issue #399: exact status mapping, tenant operation scope and RBAC UI
  // are release-critical; new executable files must not evade changed-path coverage.
  // #399 billing summary regression: retain both targeted component and billing UI coverage.
  [/^packages\/resourceportal-web\/src\/components\/billing-usage-clarity\.test\.ts$/, ["tenant-ux-patch", "reactive-web-state"]],
  [/^packages\/resourceportal-web\/src\/components\/status-tone(?:\.test)?\.tsx?$/, ["tenant-ux-patch", "security"]],
  [/^packages\/resourceportal-web\/src\/components\/(?:design-system\/primitives|ui)\.tsx$/, ["tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/components\/design-system\/confirm-action\.test\.tsx$/, ["tenant-ux-patch", "reactive-web-state", "security"]],
  [/^packages\/resourceportal-web\/src\/components\/toast\.tsx$/, ["tenant-ux-patch", "reactive-web-state", "security"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/(?:activity(?:\.test)?|activity-scope(?:\.test)?)(?:\.ts|\.tsx)$/, ["applications", "operations", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/settings(?:\.test)?\.tsx$/, ["applications", "operations", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/app-edit\.tsx$/, ["applications", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/gpu-selection(?:\.test)?\.ts$/, ["applications"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-access-(?:pages|management)(?:\.test)?\.tsx$/, ["tenant-access", "security", "tenant-ux-patch"]],
  // #399 section 3: group details, inherited permissions and strictly tenant-scoped audit RTL.
  [/^packages\/resourceportal-web\/src\/pages\/tenant-group-details\.test\.tsx$/, ["tenant-access", "security", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-invitations-error\.test\.tsx$/, ["tenant-access", "security", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-settings\.test\.tsx$/, ["tenant-ux-patch", "mcp-oauth"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant\.tsx$/, ["tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant\.final-routes\.test\.tsx$/, ["tenant-access", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-usability\.test\.tsx$/, ["tenant-access", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/(?:create-app-wizard\.tsx|(?:application-navigation|layout|networking|route)(?:\.test)?\.tsx)$/, ["tenant-ux-patch"]],
  [/^scripts\/installer\/common\.sh$/, ["upgrade-recovery", "platform-release", "installer"]],
  [/^scripts\/installer\/(target-upgrade|recovery)\.sh$/, ["upgrade-recovery", "platform-release", "installer"]],
  [/^scripts\/upgrade-recovery-from-0\.2\.78\.sh$/, ["upgrade-recovery", "platform-release", "installer"]],
  [/^test\/installer\/test-(target-upgrade|upgrade-preflight|upgrade-recovery)\.test\.mjs$/, ["upgrade-recovery"]],
  [/^test\/installer\/test-zitadel-admin-readiness\.test\.mjs$/, ["installer", "workflow", "identity"]],
  [/^packages\/resourceportal-web\/src\/App\.tsx$/, ["reactive-web-state"]],
  [/^packages\/resourceportal-web\/src\/App\.test\.tsx$/, ["reactive-web-state"]],
  [/^packages\/resourceportal-api\/src\/billing\/(?:billing-preflight\.guard(?:\.spec)?|billing-worker\.service|deployed-compute-allocation(?:\.spec)?)\.ts$/, ["billing-correctness"]],
  [/^packages\/resourceportal-api\/src\/disaster-recovery\/.*\.ts$/, ["recovery-safety"]],
  [/^packages\/resourceportal-api\/src\/internal\/(deployment-recovery\.service|stage6-worker-recovery\.spec)\.ts$/, ["recovery-safety", "registry-auth"]],
  // #539: tenant/RBAC recovery and dual-lease fencing are release-critical.
  [/^test\/deployment-recovery-swarm\/vm108-(?:smoke|lease-expiry|protocol|dual-lease|ordinary-orphan|restoration)\.cjs$/, ["recovery-safety", "deployment-rollout", "worker"]],
  [/^packages\/resourceportal-api\/src\/operations\/(?:operations\.(?:controller|service)(?:\.spec)?|executors\/deployment-operation\.executor)\.ts$/, ["operations", "security", "worker", "recovery-safety"]],
  [/^packages\/resourceportal-api\/src\/capacity\/capacity-deployment-admission\.service(?:\.spec)?\.ts$/, ["deployment-rollout", "worker", "quota-security"]],
  [/^packages\/resourceportal-api\/src\/internal\/runtime-drift-reconciler\.pagination\.spec\.ts$/, ["recovery-safety"]],
  [/^packages\/resourceportal-api\/src\/internal\/runtime-drift-reconciler\.service(?:\.spec)?\.ts$/, ["deployment-rollout", "gpu-security", "worker"]],
  // Deployment placement labels drive SingleApp-to-Gate routing isolation.
  // Include the actual renderer assertion in targeted networking verification,
  // and retain release/rollback smoke for changes to this contract.
  [/^packages\/resourceportal-api\/src\/internal\/v020-placement-networking\.spec\.ts$/, ["networking", "platform-release"]],
  [/^packages\/resourceportal-api\/src\/internal\/(?:stack-rollout\.service(?:\.spec)?|deployment-mount-paths\.spec)\.ts$/, ["deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/stack-apply\.service(?:\.spec)?\.ts$/, ["deployment-rollout", "registry-auth"]],
  [/^packages\/resourceportal-api\/src\/internal\/(?:deployment-execution-lease|stack-(?:secret|config)-provisioner\.service|stack-artifact-fencing\.spec)\.ts$/, ["recovery-safety", "deployment-rollout", "worker"]],
  [/^packages\/resourceportal-api\/test\/fixtures\/deployment-execution-lease\.ts$/, ["recovery-safety", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/internal\/stack-volume-provisioner\.service(?:\.spec)?\.ts$/, ["cross-node-storage"]],
  [/^packages\/resourceportal-api\/src\/storage-backends\/(?:nfs-remote-access-validator\.service(?:\.spec)?|shared-nfs-probe(?:\.spec)?|storage-backends\.service)\.ts$/, ["cross-node-storage"]],
  [/^packages\/resourceportal-api\/src\/operations\/executors\/volume-operation\.executors(?:\.spec)?\.ts$/, ["volume-operations"]],
  [/^packages\/resourceportal-api\/src\/volumes\/volume-usage-reconciler\.service(?:\.spec)?\.ts$/, ["volume-operations"]],
  [/^packages\/resourceportal-web\/src\/hooks\/use-api(?:\.test)?\.tsx?$/, ["reactive-web-state"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/app-edit(?:\.test)?\.tsx$/, ["reactive-web-state"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/(?:advanced-runtime-controls\.tsx|application-runtime-fields(?:\.test)?\.ts)$/, ["reactive-web-state", "quota-security", "deployment-rollout"]],
  [/^packages\/resourceportal-web\/src\/pages\/(?:billing-funding-ui\.test\.tsx|machine-credential-rotation\.test\.tsx|tenant-resources\.tsx)$/, ["reactive-web-state"]],
  [/^packages\/resourceportal-web\/src\/pages\/volume-operation-tracker(?:\.test)?\.ts$/, ["volume-operations"]],
  [/^packages\/resourceportal-api\/src\/storage-backends\/local-filesystem-storage-adapter\.service(\.spec)?\.ts$/, ["storage-isolation"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/volume-attachment-race\.spec\.ts$/, ["volume-safety"]],
  [/^packages\/resourceportal-api\/src\/internal\/isolated-docker-context(\.spec)?\.ts$/, ["registry-auth"]],
  [/^packages\/resourceportal-api\/src\/internal\/(stack-registry-auth\.service(\.spec)?|stack-apply\.service(\.spec)?|deployment-registry-isolation\.spec)\.ts$/, ["registry-auth"]],
  [/^packages\/resourceportal-api\/src\/volumes\/(volumes\.service\.ts|stage7-volume-lifecycle\.spec\.ts|deployed-volume-reference(\.spec)?\.ts)$/, ["volume-safety"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/app-groups\.service\.ts$/, ["applications", "volume-safety"]],
  [/^packages\/resourceportal-api\/src\/internal\/(deployment-domain-ownership\.spec|ingress-reconciler\.service(\.spec)?)\.ts$/, ["domains"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/(app-group-manifest(\.service)?(\.spec)?\.ts|cpu-quota-validation\.spec\.ts)$/, ["quota-security"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/dto\/create-single-app\.dto\.ts$/, ["quota-security"]],
  // Issue #414: managed TLS evidence, safe reconciliation and preflight are
  // tenant-security boundaries. Never let new regressions escape the patch CI.
  [/^packages\/resourceportal-api\/src\/internal\/(?:domain-certificate-reconciler|traefik-certificate-observer)\.service(?:\.spec)?\.ts$/, ["domains", "security", "worker"]],
  [/^packages\/resourceportal-api\/src\/internal\/deployment-tls-recovery\.spec\.ts$/, ["domains", "security", "deployment-rollout"]],
  [/^packages\/resourceportal-api\/src\/operations\/executors\/domain-operation\.executors(?:\.spec)?\.ts$/, ["domains", "operations", "security"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-domain-tls-recovery\.test\.tsx$/, ["domains", "tenant-ux-patch", "security"]],
  [/^packages\/resourceportal-api\/src\/internal\/(?:traefik-routing(?:\.spec)?|stack-runtime-traefik\.spec)\.ts$/, ["domains", "deployment-rollout", "security"]],
  [/^packages\/resourceportal-api\/src\/internal\/deployment-execution\.service\.ts$/, ["deployment-rollout", "domains", "gpu-security", "quota-security", "registry-auth", "worker"]],
  [/^packages\/resourceportal-api\/src\/internal\/deployment-stopped-resource-domain\.spec\.ts$/, ["domains"]],
  [/^packages\/resourceportal-api\/src\/internal\/deployment-cpu-validation\.spec\.ts$/, ["quota-security", "registry-auth", "worker"]],
  [/^packages\/resourceportal-api\/src\/registries\/(registries\.service(\.spec)?\.ts|registry-ping(\.spec)?\.ts)$/, ["registry-validation"]],
  [/^packages\/resourceportal-api\/README\.md$/, []],
  [/^README\.md$/, ["workflow"]],
  [/^packages\/resourceportal-api\/scripts\/smoke-(deploy|stage11-quota-concurrency|stage14-storage-backend|stage15-capacity|stage16-operations|volume-lifecycle)\.ts$/, ["release-fixtures", "swarm-smoke-fixtures", "tenant-access", "platform-release"]],
  [/^packages\/resourceportal-api\/scripts\/privileged-smoke-worker(?:\.spec)?\.ts$/, ["release-fixtures", "swarm-smoke-fixtures", "platform-release"]],
  [/^packages\/resourceportal-api\/src\/config\/production-auth-entrypoints\.spec\.ts$/, ["release-fixtures", "identity"]],
  [/^packages\/resourceportal-web\/deployment-entrypoints\.test\.mjs$/, ["release-fixtures", "workflow"]],
  [/^packages\/resourceportal-web\/final-ui-e2e-contract\.test\.mjs$/, ["release-fixtures", "swarm-smoke-fixtures"]],
  // #399 §4: changes to the real Chromium Overview→Environment E2E require the real Swarm/browser gate.
  [/^scripts\/run-stage20-real-swarm-web-e2e\.mjs$/, ["release-fixtures", "platform-release", "swarm-smoke-fixtures"]],
  [/^scripts\/run-remote-lan-static-nsenter-smoke\.sh$/, ["networking", "platform-release"]],

  [/^config\/production\/release-manifest\.schema\.json$/, ["platform-release", "workflow"]],
  [/^scripts\/release-rollback-policy\.mjs$/, ["platform-release", "workflow"]],
  [/^scripts\/run-automatic-rollback-smoke\.sh$/, ["platform-release", "workflow"]],
  [/^scripts\/rollback-zitadel-runtime\.sh$/, ["platform-release", "workflow"]],
  [/^scripts\/publish-tested-release-image\.sh$/, ["platform-release", "workflow"]],
  [/^scripts\/audit-v02129-release-recovery\.mjs$/, ["platform-release", "workflow"]],
  [/^scripts\/release-backlog-recovery\.mjs$/, ["platform-release", "workflow"]],
  [/^scripts\/release-backlog-131\.mjs$/, ["platform-release", "workflow"]],
  [/^scripts\/audit-v02130-release-recovery\.mjs$/, ["platform-release", "workflow"]],
  [/^test\/installer\/test-remote-lan-gate-agent\.py$/, ["networking", "platform-release"]],
  // Managed Gate migration tests run in patch CI as well as privileged real Swarm;
  // unknown root Python files still fail closed instead of being skipped.
  [/^test\/test_gate_authorization_lease\.py$/, ["networking", "security"]],
  [/^test\/test_gate_(?:managed_uplink|uplink_installer|netplan_uplink|native_nm_uplink|handshake_window)\.py$/, ["networking"]],
  [/^test\/installer\/test-v020-placement-networking\.sh$/, ["installer", "platform-release", "networking"]],
  [/^test\/installer\/test-zitadel-management\.sh$/, ["installer", "platform-release", "identity"]],
  [/^config\/observability\//, ["observability"]],
  [/^docker-compose\.yml$/, ["runtime-config"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/(app-groups\.controller\.ts|app-groups\.module\.ts|single-app-logs\.service(\.spec)?\.ts)$/, ["applications"]],
  [/^packages\/resourceportal-api\/src\/service-identities\//, ["identity", "security"]],
  [/^packages\/resourceportal-api\/src\/identity-providers\//, ["identity"]],
  [/^packages\/resourceportal-api\/src\/network-egress\//, ["egress", "networking"]],
  [/^packages\/resourceportal-api\/src\/observability\//, ["observability"]],
  [/^packages\/resourceportal-api\/src\/operations\/operations\.repository(?:\.spec)?\.ts$/, ["operations"]],
  [/^packages\/resourceportal-api\/src\/operations\/app-group-delete-requeue\.spec\.ts$/, ["operations"]],
  [/^packages\/resourceportal-api\/src\/prisma\/raw-sql-policy\.spec\.ts$/, ["operations"]],
  // ResourceBot billing idempotency is a cross-replica financial security boundary.
  [/^packages\/resourceportal-api\/src\/resource-bot\/resource-bot-(?:billing\.service|reservation-concurrency\.spec)\.ts$/, ["resource-bot", "security"]],
  [/^packages\/resourceportal-api\/src\/resource-bot\//, ["resource-bot"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-resource-bot(?:\.test)?\.tsx$/, ["resource-bot", "security"]],
  // Permissionless tenant identities must never inherit RP authorization
  // from bare membership, even on older routes without a permission decorator.
  [/^packages\/resourceportal-api\/src\/tenants\/tenants\.service(\.spec)?\.ts$/, ["tenant-access", "security"]],
  [/^packages\/resourceportal-api\/src\/auth\/(tenant-context\.guard|stage2-permission-model)(\.spec)?\.ts$/, ["tenant-access", "security", "mcp-oauth"]],
  [/^packages\/resourceportal-api\/src\/tenants\//, ["tenant-access"]],
  [/^packages\/resourceportal-web\/(?:server|production-ui\.test)\.mjs$/, ["web-response-headers", "web-proxy"]],
  [/^packages\/resourceportal-web\/(server|proxy-target(\.test)?)\.mjs$/, ["web-proxy"]],
  [/^packages\/resourceportal-api\/src\/networking\//, ["networking"]],
  [/^packages\/resourceportal-api\/src\/security\//, ["security"]],
  [/^packages\/resourceportal-web\/src\/security\//, ["security"]],
  [/^packages\/resourceportal-api\/scripts\/smoke-stage9-ingress\.ts$/, ["domains", "applications"]],
  [/^packages\/resourceportal-api\/scripts\/setup-federation-e2e\.ts$/, ["identity", "security"]],
  [/^packages\/resourceportal-api\/scripts\/bootstrap-zitadel\.ts$/, ["identity", "security", "installer"]],
  [/^scripts\/run-federation-e2e\.sh$/, ["identity", "security"]],
  // Browser federation changes must select identity/security checks and cannot bypass the full release browser gate.
  [/^scripts\/run-v019-final-ui-e2e\.mjs$/, ["identity", "security", "workflow"]],
  [/^scripts\/(?:run-federation-browser-e2e|federation-zitadel-user-projection)\.mjs$/, ["identity", "security"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-usability\.test\.tsx$/, ["domains"]],
  [/^scripts\/verify-stage20-management-matrix\.mjs$/, ["platform-release", "platform-admin-ui"]],
  [/^packages\/resourceportal-api\/src\/(domains|platform-dns)\//, ["domains"]],
  [/^packages\/resourceportal-api\/src\/mcp\/admin-mcp-protocol\.service(\.spec)?\.ts$/, ["bug-reports", "platform-admin-ui"]],
  // OAuth protected-resource/authorization-server .well-known routing lives
  // outside the /mcp and /auth directories. An unclassified change to this
  // public routing could silently disable issuer discovery or expose tokens.
  [/^packages\/resourceportal-api\/src\/config\/global-prefix-config\.ts$/, ["mcp-oauth", "security", "identity", "workflow"]],
  [/^scripts\/run-mcp-oauth-consent-browser-e2e\.mjs$/, ["mcp-oauth", "identity", "security", "workflow"]],
  [/^packages\/resourceportal-api\/src\/auth\/auth-session\.service(\.spec)?\.ts$/, ["security", "mcp-oauth"]],
  [/^packages\/resourceportal-api\/src\/mcp\//, ["mcp-oauth"]],
  [/^packages\/resourceportal-api\/src\/auth\//, ["mcp-oauth"]],
  [/^packages\/resourceportal-api\/src\/bug-reports\//, ["bug-reports"]],
  // Explicitly classify only the Bug Report Dialog and its regression fixture.
  [/^packages\/resourceportal-web\/src\/components\/bug-report-dialog(?:\.test)?\.tsx$/, ["bug-reports"]],
  [/^packages\/resourceportal-api\/src\/app-groups\/app-groups\.service\.ts$/, ["applications"]],
  [/^packages\/resourceportal-api\/src\/platform-infrastructure\//, ["platform-release"]],
  [/^packages\/resourceportal-api\/src\/operations\/executors\/platform-release-update-operation\.executor(\.spec)?\.ts$/, ["platform-release"]],
  [/^packages\/resourceportal-api\/src\/operations\/operation\.types\.ts$/, ["worker", "platform-release"]],
  [/^packages\/resourceportal-api\/src\/storage-backends\/storage-command-runner\.service\.ts$/, ["platform-release"]],
  [/^packages\/resourceportal-api\/src\/observability\/worker-runtime-observability/, ["worker"]],
  [/^packages\/resourceportal-api\/src\/worker-reconcile-lane(\.spec)?\.ts$/, ["worker", "networking"]],
  [/^packages\/resourceportal-api\/src\/volumes\/volume-usage-reconciler\.service(\.spec)?\.ts$/, ["worker", "volume-operations"]],
  [/^packages\/resourceportal-api\/src\/(worker-execution.module|worker.runner)\.ts$/, ["worker", "platform-release"]],
  // Startup-order regression guards the independent operation poller (#365).
  [/^packages\/resourceportal-api\/src\/worker-startup-resync\.spec\.ts$/, ["worker", "operations", "platform-release"]],
  [/^packages\/resourceportal-api\/(prisma\/|src\/prisma\/seed\.ts)/, ["schema", "networking"]],
  [/^packages\/resourceportal-sdk\//, ["sdk"]],
  [/^packages\/resourceportal-cli\//, ["cli"]],
  [/^packages\/resourceportal-help\//, ["help"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-storage-pages(\.test)?\.tsx$/, ["domains"]],
  // #399 §12 domain/root/endpoint RTL contracts must run under explicit domain and tenant UI gates.
  [/^packages\/resourceportal-web\/src\/pages\/section12-domain-workspaces\.test\.tsx$/, ["domains", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-access-pages\.tsx$/, ["tenant-access"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-activity-pages\.tsx$/, ["operations"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-activity-pages\.test\.tsx$/, ["operations", "tenant-ux-patch"]],
  [/^packages\/resourceportal-web\/src\/pages\/tenant-settings\.tsx$/, ["mcp-oauth"]],
  // App Group domain diagnostics require the ownership and application regressions.
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/domain-preflight(?:\.test)?\.tsx$/, ["domains", "applications"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/app-detail(\.test)?\.tsx$/, ["applications"]],
  [/^packages\/resourceportal-web\/src\/pages\/app-group\/create-app-wizard\.test\.tsx$/, ["applications"]],
  [/^packages\/resourceportal-web\/src\/pages\/(platform|platform-final-pages|platform-mcp|platform\.final-routes\.test)\.tsx$/, ["platform-admin-ui", "platform-release"]],
  [/^packages\/resourceportal-web\/src\/pages\/quota-payload(?:\.test)?\.ts$/, ["platform-admin-ui"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-security-ops(?:\.test)?\.tsx$/, ["platform-admin-ui", "operations", "security", "observability"]],
  [/^packages\/resourceportal-web\/src\/pages\/platform-network-egress(?:\.test)?\.tsx$/, ["platform-admin-ui", "egress"]],
  [/^packages\/resourceportal-web\/src\/components\/shell\.tsx$/, ["platform-admin-ui"]],
  [/^packages\/resourceportal-web\/src\/pages\/(device-vpn|tenant-networking|help)/, ["web-console"]],
  [/^packages\/resourceportal-web\/src\/components\/tenant-section-tabs\.tsx$/, ["web-console"]],
  [/^packages\/resourceportal-web\/package\.json$/, ["web-console"]],
  [/^scripts\/installer\/control-plane\.sh$/, ["platform-release", "installer", "networking"]],
  [/^scripts\/installer\/(config|identity|lifecycle|releases|smtp|upgrade)\.sh$/, ["platform-release", "installer"]],
  [/^scripts\/upgrade-recovery-from-0\.2\.68\.sh$/, ["platform-release", "installer"]],
  [/^test\/installer\/test-(releases|control-plane)\.sh$/, ["platform-release", "installer"]],
  [/^test\/installer\/test-swarm-required-capabilities\.sh$/, ["platform-release", "installer", "networking"]],
  [/^test\/installer\/test-remote-lan-dhcp\.py$/, ["networking"]],
  [/^scripts\/installer\/(firewall|diagnostics)\.sh$/, ["installer", "networking"]],
  [/^test\/installer\/test-workflows\.sh$/, ["workflow"]],
  [/^test\/installer\/test-(host-runtime|diagnostics|core)\.sh$/, ["installer"]],

  [/^scripts\/run-(device-vpn|gate)-dataplane-smoke\.sh$/, ["networking", "workflow"]],
  [/^scripts\/run-remote-lan-l2-dhcp-smoke\.sh$/, ["networking", "workflow"]],
  [/^scripts\/remote-lan-lease-soak\.py$/, ["networking", "security", "workflow"]],
  [/^scripts\/run-remote-lan-real-controlplane-fault\.sh$/, ["networking", "security", "workflow"]],
  [/^test\/test_real_controlplane_fault_guard\.py$/, ["networking", "security", "workflow"]],
  [/^test\/test_remote_lan_lease_soak\.py$/, ["networking", "security", "workflow"]],
  // Running Gateway sysctl in real Swarm is networking and release-critical.
  [/^scripts\/run-remote-lan-gateway-sysctl-swarm-smoke\.sh$/, ["networking", "workflow"]],
  [/^config\/production\/stack\.yml\.tpl$/, ["networking", "platform-release"]],
  [/^Dockerfile$/, ["platform-release"]],
  // CI changes affecting real Swarm wiring must exercise BOTH independent
  // runners, not merely pass static YAML parsing or ordinary unit tests.
  [/^\.github\/workflows\/swarm-integration\.yml$/, ["workflow", "networking", "swarm-smoke-fixtures"]],
  [/^\.github\/workflows\//, ["workflow"]],

  [/^scripts\/next-main-release\.mjs$/, ["platform-release", "workflow"]],
  [/^scripts\/(fastfix-test-plan|release-validation-mode|test-catalog|run-test-suite|test-selection|test-matrix|report-ci-timings)\.mjs$/, ["workflow"]],
  [/^test\/cli\/test-release-package\.sh$/, ["cli"]],
  [/^test\/.*\.test\.mjs$/, ["workflow"]],
  [/^config\/test-(suites|migrations)\.json$/, ["workflow"]],
  [/^(package\.json|package-lock\.json)$/, ["dependency", "cli"]],
  [/^\.mailmap$/, ["workflow"]],
  [/^\.env\.example$/, []],
  [/^docs\//, []],
  [/^AGENTS\.md$/, []],
  [/^config\/release-milestones\.json$/, ["workflow"]],
];

export function selectProfiles(paths) {
  const profiles = new Set();
  const unclassified = [];
  for (const path of paths) {
    const entry = classifiers.find(([regex]) => regex.test(path));
    if (!entry) {
      unclassified.push(path);
      continue;
    }
    for (const profile of entry[1]) profiles.add(profile);
  }
  if (unclassified.length > 0) {
    throw new Error(
      "Fastfix has unclassified changes; add explicit targeted coverage or use milestone/full CI:\n" +
        unclassified.join("\n"),
    );
  }
  return {
    profiles: [...profiles].sort(),
    vpnSmoke: profiles.has("networking"),
    // Force the isolated real-Swarm integration gate for terminal/exec changes,
    // independently of the VPN-only dataplane smoke selection.
    swarmSmoke:
      profiles.has("networking") ||
      profiles.has("container-terminal") ||
      profiles.has("gpu-security") ||
      profiles.has("swarm-smoke-fixtures") ||
      profiles.has("sso-live"),
    // SEC-04: browser/device-consent proof is required for every release candidate.
    // Never infer that auth is unaffected from a path allowlist (including deletions).
    loginV2Required: true,
    capacitySmoke: profiles.has("capacity-smoke"),
    gpuSmoke: profiles.has("gpu-security"),
    changedPaths: [...paths],
  };
}

/**
 * Resolve the actual executable commands for selected Fast Fix profiles.
 * Tests use the same helper as --run, so merely mapping a changed file to
 * a profile cannot silently omit that file's regression fixture.
 */
export function commandsForProfiles(profiles) {
  const selected = new Map();
  for (const profile of profiles) {
    const entries = commands[profile];
    if (!entries) throw new Error("Unknown Fast Fix profile: " + profile);
    for (const command of entries) selected.set(JSON.stringify(command), command);
  }
  return [...selected.values()];
}

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx === -1 ? undefined : process.argv[idx + 1];
}

if (process.argv[1]?.endsWith("fastfix-test-plan.mjs")) {
  const base = readArg("--base");
  const head = readArg("--head") ?? "HEAD";
  if (!base) throw new Error("--base is required (previous tag or PR base SHA)");
  const files = execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=ACMRT", `${base}...${head}`],
    { encoding: "utf8" },
  ).trim().split("\n").filter(Boolean);
  const plan = selectProfiles(files);
  console.log(JSON.stringify(plan, null, 2));
  const output = readArg("--github-output");
  if (output) appendFileSync(output, [
    `vpn_smoke=${plan.vpnSmoke}`,
    `swarm_smoke=${plan.swarmSmoke}`,
    `gpu_smoke=${plan.gpuSmoke}`,
    `capacity_smoke=${plan.capacitySmoke}`,
    `login_v2_required=${plan.loginV2Required}`,
    `federation_required=${plan.profiles.some((p) => ["identity", "mcp-oauth", "tenant-access", "security"].includes(p))}`,
    `installer_required=${plan.profiles.some((p) => ["installer", "platform-release", "runtime-config", "workflow"].includes(p))}`,
    "",
  ].join("\n"));
  if (process.argv.includes("--run")) {
    const selected = new Map(
      commandsForProfiles(plan.profiles).map((command) => [JSON.stringify(command), command]),
    );
    // Mandatory for every patch; scoped tests must never suppress dependency audit.
    selected.set("mandatory-dependency-audit", ["npm", "audit", "--audit-level=high"]);
    for (const command of selected.values()) {
      console.log(`Targeted: ${command.join(" ")}`);
      const result = spawnSync(command[0], command.slice(1), {
        stdio: "inherit",
        env: process.env,
      });
      if (result.status !== 0) process.exit(result.status || 1);
    }
  }
}
