# Orphaned deployment rollback reconciliation (#539)

An exhausted Operation can be Failed while the mirrored AppGroupDeployment is RollingBack. Do not retry the generic deployment Operation, modify the database, remove nodes, or release GPU allocations to unblock it.

## Preconditions
- Deploy a reviewed release containing the recovery endpoint on every API and worker replica first. Quiesce obsolete workers and verify that no old Docker mutation is in flight. Lease expiry alone does not prove a disconnected or legacy Docker client has stopped. If the manager or database connection was lost during an apply, establish quiescence before recovery; a PostgreSQL advisory lock cannot fence an already accepted Docker API request after session loss.
- Verify tenant, AppGroup, Operation/deployment UUID, correlation ID, exhausted attempt and both leases. Keep the failed deployment and successful rollback target history. Use the supported tenant operations read API, deployment events, and worker logs.
- Inspect all Swarm nodes, service and task specs, including shutting-down tasks, image references, resource limits, and dedicated GPU ownership. Do not remove an unreachable node merely to pass this check. A mutable tag alone cannot prove historical image content; obtain independent immutable image evidence where target snapshots lack a digest.
- The authenticated operator must have both operation.retry and appgroup.deploy in this tenant. Production recovery requires separate operational authorization.

## Inspection-only request
POST /api/tenants/{tenantId}/operations/{operationId}/reconcile-rollback with a new Idempotency-Key header and the usual authenticated/CSRF-protected session. This uses the existing Operation UUID, not a new deployment. The request returns 202 for a queued attempt. Repeating the same key returns the existing state without adding an attempt.

Poll the exact Operation and deployment events. A busy runtime fence, live lease, missing ownership evidence, node/task census failure, resource mismatch or stale lease must not complete the deployment. Resolve the cause and use a new key only after the previous attempt is terminal and both leases have expired. The endpoint does not apply the stack or delete/release dedicated GPU reservations.

Success requires both rows RolledBack/Completed, the original successful target version, preserved draft, cleared leases and a matching audit entry. Only then consider a new deployment under normal admission checks. Never force it past the active-deployment boundary.

## Incident evidence
For #539, the affected operation/deployment UUID is 7d7cfe50-2441-4877-bfe8-e4a962d483e9 and the reported target is v145. These identifiers are incident references, not defaults. Confirm tenant and runtime evidence through supported read-only tools before attempting any action. The original cause of the census timeout remains unconfirmed.

## Regression evidence and replay
The manual VM108 smoke fixture is `test/deployment-recovery-swarm/vm108-smoke.cjs`. It is intentionally restricted to the isolated rp-sandbox single-node Swarm and a separate empty rp539vN database on the rp539-db-live test container. It requires the API compiled at /work, the sandbox Docker CLI/socket and explicit RP539_SANDBOX_FIXTURE=isolated-vm108. Provision the fixture stack rp_53900000_0000_4000_8000_000000000010 with a single alpine:3.20 web service, sleep command, NVIDIA_VISIBLE_DEVICES=void, 0.1 CPU and 16 MiB memory before running. Never run this fixture against existing application data or an actual incident. Clean up only the fixture stack and fixture database/container.

VM108 evidence on 2026-11-30: exhausted mirrored Operation, active lease denial, tenant denial, stale heartbeat/finalization denial, concurrent same/different keys, 1/1 replicas with incorrect RAM denied, competing advisory lock denied, successful inspection-only recovery with unchanged service version, and subsequent deployment v147 via real admission + worker + Swarm succeeded (48 MiB observed). Earlier VM108 evidence includes a real SIGKILL and natural lease expiry. No physical GPU or multi-node hardware is available on VM108, so those cases are not claimed as live-tested. Exact historical digest evidence and original production census failure remain separate incident checks.

## Candidate validation (2026-11-30)
Full API regression: 2016 passed, one skipped, zero failures; 301 files passed and one skipped. Focused fencing and rollback tests: 57/57. Operations HTTP/service tests: 6/6. Fastfix planner: 100/100; test catalog and matrix validation, fixture syntax, diff whitespace and VM108 API build passed. Full local monorepo lint hit the Workspace memory limit (exit 134), and the remaining local pipeline was cancelled after the API regression to avoid further resource exhaustion. Full CI lint/test/build, installer and CLI checks, independent security review and the required isolated automatic release rollback gate remain mandatory before Merge Queue. This candidate is not a production deployment authorization.
