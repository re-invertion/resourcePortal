-- Separate evidence that an observed upstream client id came from an accepted
-- 201 response whose complete registration metadata passed validation.
-- Existing rows default to false: a previously recorded id cannot be proven
-- to have passed validation and stays subject to operator reconciliation.
ALTER TABLE "McpOAuthUpstreamRegistration"
  ADD COLUMN "observedClientValidated" BOOLEAN NOT NULL DEFAULT false;
