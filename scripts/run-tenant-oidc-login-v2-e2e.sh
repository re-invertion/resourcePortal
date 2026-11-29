#!/usr/bin/env bash
# Disposable GitHub-hosted ONLY; never touch an active Swarm or user sessions.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${RP_LOGIN_V2_E2E_ISOLATED:-}" == true &&
   "${ZITADEL_VERSION:-}" == v4.19.5 ]] || {
  echo 'Refusing to run non-isolated or unpatched Login V2 test' >&2; exit 2;
}
[[ "$(docker info --format '{{.Swarm.LocalNodeState}}')" != active ]] || {
  echo 'Refusing active Docker Swarm' >&2; exit 2;
}
export COMPOSE_PROJECT_NAME=rp532-login-v2-ci
compose=(docker compose -f test/federation/docker-compose.yml -f test/tenant-oidc-login-v2/docker-compose.yml)
proxy_pid=""
invitation_env_created=false
cleanup() {
  local code=$?
  if [[ -n "$proxy_pid" ]]; then
    kill "$proxy_pid" >/dev/null 2>&1 || true
    wait "$proxy_pid" >/dev/null 2>&1 || true
  fi
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f var/federation/zitadel/login-client.pat
  if [[ "$invitation_env_created" == true ]]; then rm -f .env; fi
  exit "$code"
}
trap cleanup EXIT INT TERM
mkdir -p var/federation/zitadel/tls
chmod 700 var/federation/zitadel/tls
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -keyout var/federation/zitadel/tls/issuer.key \
  -out var/federation/zitadel/tls/issuer.crt \
  -subj '/CN=localhost/O=RP disposable Login V2 E2E' \
  -addext 'subjectAltName=DNS:localhost' \
  -addext 'basicConstraints=critical,CA:TRUE' >/dev/null 2>&1
chmod 600 var/federation/zitadel/tls/issuer.key
export NODE_EXTRA_CA_CERTS="$root/var/federation/zitadel/tls/issuer.crt"
export LOGIN_SESSION_COOKIE_SECRET="$(openssl rand -hex 32)"
"${compose[@]}" up -d rp-postgres zitadel-postgres zitadel mailpit
node scripts/tenant-oidc-login-v2-proxy.cjs &
proxy_pid=$!
ready=false
for ((i=0;i<120;i++)); do
  if curl --cacert "$NODE_EXTRA_CA_CERTS" -fsS --max-time 3 \
    https://localhost:8443/debug/healthz >/dev/null 2>&1 &&
     [[ -s var/federation/zitadel/login-client.pat &&
        -s var/federation/zitadel/admin.pat ]]; then
    ready=true; break
  fi
  sleep 2
done
[[ "$ready" == true ]] || {
  echo 'Isolated API or IAM_LOGIN_CLIENT PAT did not become ready' >&2; exit 1;
}
"${compose[@]}" up -d zitadel-login
healthy=false
for ((i=0;i<90;i++)); do
  if curl --cacert "$NODE_EXTRA_CA_CERTS" -fsS --max-time 3 \
    https://localhost:8443/ui/v2/login/healthy >/dev/null 2>&1; then
    healthy=true; break
  fi
  sleep 2
done
[[ "$healthy" == true ]] || {
  echo 'Real Login V2 container unavailable behind HTTPS router' >&2; exit 1;
}
node test/tenant-oidc-login-v2/smoke.cjs
node test/tenant-oidc-login-v2/consent-e2e.cjs

# Required additional #537 registration regression on the same real Login V2
# frontend and pinned issuer. The exact-SHA output is emitted only after it
# succeeds, in addition to the existing PKCE/device-consent suite.
[[ ! -e .env ]] || { echo 'Refusing to overwrite an existing environment file' >&2; exit 1; }
invitation_env_created=true
cat >.env <<EOF
NODE_ENV=test
DATABASE_URL=postgresql://resource_portal:resource_portal@localhost:55432/resource_portal?schema=public
AUTH_MODE=dev
OIDC_ISSUER_URL=https://localhost:8443
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=
OIDC_AUDIENCE=
OIDC_PROVIDER_TYPE=zitadel
OIDC_REDIRECT_URI=https://localhost:8443/auth/callback
OIDC_POST_LOGOUT_REDIRECT_URI=https://localhost:8443/auth/logout
ZITADEL_MANAGEMENT_URL=https://localhost:8443
ZITADEL_ORGANIZATION_ID=
ZITADEL_PROJECT_ID=
ZITADEL_BOOTSTRAP_PAT_FILE=$root/var/federation/zitadel/admin.pat
ZITADEL_BOOTSTRAP_ORGANIZATION_NAME="RP Isolated Login V2 Invitation"
ZITADEL_BOOTSTRAP_PROJECT_NAME="RP Isolated Login V2 Invitation"
ZITADEL_BOOTSTRAP_APP_NAME="RP Tenant Login V2 Invitation Test"
ZITADEL_BOOTSTRAP_REDIRECT_URIS=https://localhost:8443/auth/callback
ZITADEL_BOOTSTRAP_POST_LOGOUT_REDIRECT_URIS=https://localhost:8443/auth/logout
ZITADEL_BOOTSTRAP_TEST_USER_USERNAME=tenant-oidc-bootstrap
ZITADEL_BOOTSTRAP_TEST_USER_EMAIL=bootstrap@example.test
ZITADEL_BOOTSTRAP_TEST_USER_PASSWORD=TestOnlyE2ePass!123
EOF

npm --workspace @resource-portal/api run zitadel:bootstrap
set -a
# shellcheck disable=SC1091
source "$root/.env"
set +a
export TENANT_OIDC_E2E_ISOLATED=true
export ZITADEL_MANAGEMENT_TOKEN="$(tr -d '\r\n' <"$root/var/federation/zitadel/admin.pat")"

(
  cd packages/resourceportal-api
  npx prisma migrate deploy
  npx ts-node --files scripts/tenant-oidc-live-e2e.ts --login-v2-invitation-only
)
