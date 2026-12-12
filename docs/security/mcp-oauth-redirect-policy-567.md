# MCP OAuth redirect policy for standards-compliant clients (#567)

Tenant MCP (`/api/mcp/oauth`) historically accepted only ChatGPT callbacks at
Dynamic Client Registration and authorization. Standards-compliant native and
hosted MCP clients (Agent Canvas/OpenHands, Claude, Cursor, VS Code) therefore
could not obtain tokens. Admin MCP already used the ZITADEL issuer directly but
had no explicit redirect policy test.

## Policy

`packages/resourceportal-api/src/auth/mcp-oauth-redirect-policy.ts` implements
one policy shared by:

- Tenant MCP DCR and authorization (`mcp-resource-oauth.service.ts`),
- the ZITADEL DCR compatibility proxy (`mcp/mcp-oauth-dcr.service.ts`),
- the legacy ZITADEL DCR client verifier used by the Actions V2 token action
  (`app-consumers/mcp-dcr-client-verifier.service.ts`),
- environment validation (`config/env.validation.ts`).

An absolute redirect URI is accepted when it fits **one** of these forms:

1. **Native loopback**: `http://127.0.0.1:<port>/<path>`,
   `http://[::1]:<port>/<path>`, or HTTPS on those hosts. `localhost`,
   `0.0.0.0` and private/link-local addresses are not accepted as loopback
   because RFC 8252 requires the IP literal.
2. **ChatGPT callback**: `https://chatgpt.com/connector/oauth/<id>` or the
   exact `https://chatgpt.com/connector_platform_oauth_redirect`.
3. **Exact pre-registered hosted URI**: must equal, byte for byte, an entry in
   `RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS`.

All forms reject userinfo, fragments, wildcards, non-HTTP(S) schemes and an
empty path. Query strings are allowed so providers such as Cursor
(`?cursorHostId=...`) and OpenHands work; pre-registered entries remain exact
string matches, so a query at a hosted provider must be pre-registered
explicitly. Native loopback clients keep the RFC 8252 ephemeral-port model, so
only host and path shape are constrained there.

## Configuration

```yaml
RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS: >-
  ["https://agent.example.com/api/mcp/oauth/callback",
   "https://cursor.example.com/oauth/callback"]
```

The value must be a JSON array of HTTPS URIs, maximum 64 entries, each at
most 1000 characters. Comma-separated shorthand is not accepted. Startup
validation fails closed on invalid, non-HTTPS, loopback, ChatGPT-shaped or
wildcard entries.

## Security invariants

- A DCR registration is still an explicitly identified client; redirects must
  pass the same policy at registration, authorization, refresh and token
  issuance.
- Pre-registered URIs are exact matches. No prefix, suffix or subdomain match.
- Tenant MCP tokens remain opaque RP tokens bound to one tenant resource. In
  resource-OAuth mode, ZITADEL JWTs are still rejected for tenant MCP.
- A ZITADEL-issued DCR token in the Actions V2 path requires either current
  tenant MCP entitlement (legacy mode) or a verified Platform Admin subject
  (Admin MCP); the existing guards re-check access on every request.
- A client whose ZITADEL registration mixes a valid and an invalid redirect is
  rejected as a whole.
