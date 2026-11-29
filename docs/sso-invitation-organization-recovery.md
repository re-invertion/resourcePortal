# Invitation organization mismatch (APP-m92d, #537)

## Confirmed reproduction

On a disposable ZITADEL 4.19.5 instance with different default and RP-project
owner organizations, browser self-registration using the former invitation
scope (openid profile email) placed a new human in the default organization.
After real SMTP verification and a direct active rp.tenant.member User Grant
to the tenant project, login displayed APP-m92d, with no callback. Registering
a fresh synthetic human with the configured RP organization scope and
resourceowner scope instead placed the human in the project owner organization.
With an equivalent direct User Grant, the same tenant client issued an
authorization code and token (HTTP 200); signature, issuer, audience, subject,
nonce and resource owner were verified. Both tenant project checks stayed on.
No Project Grant to the foreign organization was created.

This is an isolated upstream Login V1 HTTP browser reproduction, not evidence
that the full RP HTTPS callback, Actions V2, or Login V2 path passed, nor proof
of the resource owner of a specific production account.

## Read-only investigation (operator)

Use the configured, verified issuer and its authorized Management API credentials.
Keep PATs, tokens, emails and raw responses out of terminal transcripts, issues
and logs. In a restricted operator session:

1. Resolve the RP account's existing native identity by immutable issuer and
   subject, not email; verify the active RP membership, sso-login and exact
   app grant. Do not edit the database.
2. GET /management/v1/users/{subject}; check exact ID, Active state and
   details.resourceOwner. GET /management/v1/projects/{projectId}; check
   the actual owner, active state and both project checks. Compare with
   ZITADEL_ORGANIZATION_ID and inspect the application's exact client/project.
3. Search User Grants for that subject, check the exact grant ID, subject,
   project, owner, state, role and completeness. Inspect Project Grants for
   the project, including any external organization delegation. Do not create
   or widen grants. Inspect the active Actions V2 target and preaccesstoken
   binding, interrupt-on-error and exact-client entitlement.
4. Record only redacted result categories (same/foreign owner, active/missing/
   ambiguous grant, exact-client granted/denied). If any required fact is
   missing, stop; treat readiness as unverified. Confirm the installed RP
   and ZITADEL versions independently.

## Recovery, dry run and explicit authorization

- Same owner and missing grant: confirm an active authorized RP entitlement
  and live certified Actions V2 binding, then propose normal tenant
  reconciliation. Obtain the tenant administrator's authorization before
  executing the existing reconciliation/activation operation. A tracked grant
  is recoverable only after an exact grant read returns HTTP 404 and the
  complete upstream inventory confirms absence or a unique verified direct
  replacement. The existing RP tracking row is retained; invalid ownership,
  conflicting roles, incomplete/ambiguous inventory and transport failures
  leave the provider disabled. Recheck
  ownership, readiness, exact-client authorization, revocation and unrelated
  client denial. Do not use direct SQL or bypass checks.
- Both public onboarding and authenticated SSO invitation acceptance verify
  the persisted native issuer/subject and active organization before consuming
  the invitation, writing entitlement or invalidating tenant readiness.
- Foreign owner: fail closed; an active direct User Grant alone is insufficient.
  Do not auto-create a Project Grant, move or delete the human, create a
  replacement identity or link by email. Preserve the account and its issuer/
  subject link. Escalate to the IAM owner for a separately authorized,
  audited, provider-supported recovery preserving identity, or an explicitly
  designed least-privilege cross-organization authorization policy. Revalidate
  every affected entitlement, not just Home Assistant.
- Ambiguous identity/grant or API failure: stop, preserve evidence and retry
  read-only investigation after the provider recovers. No speculative grant.

## Deployment and rollback

Release only after protected review and all PR and merge-group tests pass.
Do not deploy as part of this issue. Use the existing signed release and
verified rollback policy, never disable project checks or Actions V2.
Prior-version rollback may reintroduce the incorrect invitation scope; stop
new invitations if rolling back until safe operation is restored. Do not
reverse recovery actions or alter existing identities automatically.
