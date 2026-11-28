/** Disposable runner only: real browser registration and real invitation callback.
 * Only delivery of the RP invitation link is stubbed; ZITADEL's initialization
 * email is delivered over SMTP to isolated Mailpit. No token or code logging.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { chromium } from "playwright";
import type { TenantInvitationOnboardingService } from "../src/tenants/tenant-invitation-onboarding.service";

export const invitationCallback = "https://localhost:8768/api/invitations/onboard/callback";

export async function registerInvitedHuman(input: {
  onboarding: TenantInvitationOnboardingService;
  token: string;
  email: string;
  password: string;
}) {
  assert.equal(process.env.TENANT_OIDC_E2E_ISOLATED, "true");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.match(input.email, /^rp537-[a-f0-9]+@example\.test$/);
  const started = await input.onboarding.start(input.token, true);
  assert.equal(new URL(started.url).origin, "https://localhost:8443");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  let callback: URL | undefined;
  let stage = "callback-listener";
  // A real TLS callback is needed: Playwright request routing is not a
  // substitute for receiving a cross-origin redirect after an OAuth flow.
  // Never log a request URL, raw query, code, verifier or browser error.
  const callbackUrl = new URL(invitationCallback);
  const server = createServer({
    cert: readFileSync("../../var/federation/zitadel/tls/issuer.crt"),
    key: readFileSync("../../var/federation/zitadel/tls/issuer.key"),
  }, (request, response) => {
    const url = new URL(request.url ?? "/", callbackUrl);
    if (request.method !== "GET" || url.origin !== callbackUrl.origin ||
        url.pathname !== callbackUrl.pathname || callback) {
      response.writeHead(404).end();
      return;
    }
    callback = url;
    response.writeHead(200, {
      "content-type": "text/plain", "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    }).end("Isolated callback received");
  });
  const pathCategory = () => {
    const url = new URL(page.url());
    if (url.origin === callbackUrl.origin && url.pathname === callbackUrl.pathname) return "callback";
    if (url.origin !== "https://localhost:8443") return "other";
    const safePaths = ["/ui/login/login", "/ui/login/register", "/ui/login/user/init",
      "/ui/login/password", "/ui/login/mfa/prompt", "/ui/login/verifyemail",
      "/ui/login/verifyemail/done", "/ui/login/loginname", "/ui/login/error"];
    return safePaths.includes(url.pathname) ? url.pathname : "issuer-other";
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(8768, "127.0.0.1", resolve);
    });
    stage = "registration-form";
    await page.goto(started.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.locator('[name=firstname]').fill("RP");
    await page.locator('[name=lastname]').fill("Invitation");
    await page.locator('[name=email]').fill(input.email);
    await page.locator('[name=register-password]').fill(input.password);
    await page.locator('[name=register-password-confirmation]').fill(input.password);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    stage = "email-delivery";
    let code: string | null = null;
    const mail = "http://127.0.0.1:8025";
    for (let attempt = 0; attempt < 60 && !code; attempt++) {
      const result = await fetch(mail + "/api/v1/search?query=" + encodeURIComponent("to:" + input.email), {
        signal: AbortSignal.timeout(5_000), redirect: "error",
      });
      if (result.ok) {
        const list = await result.json() as { messages?: Array<{ ID: string }> };
        const id = list.messages?.[0]?.ID;
        if (id) {
          const message = await fetch(mail + "/api/v1/message/" + encodeURIComponent(id), {
            signal: AbortSignal.timeout(5_000), redirect: "error",
          });
          assert.ok(message.ok, "Isolated initialization message unavailable");
          const body = await message.json() as { Text?: string; HTML?: string };
          for (const candidate of (body.Text ?? body.HTML ?? "").match(/https?:\/\/[^\s)]+/g) ?? []) {
            try {
              const link = new URL(candidate);
              if (link.origin === "https://localhost:8443" && link.searchParams.has("code")) {
                code = link.searchParams.get("code");
                break;
              }
            } catch { /* Ignore non-URL mail text. */ }
          }
        }
      }
      if (!code) await page.waitForTimeout(1000);
    }
    assert.ok(code, "No real ZITADEL initialization code delivered");
    stage = "email-verification";
    await page.locator('[name=code]').fill(code);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    stage = "browser-callback";
    let enteredName = false;
    let enteredPassword = false;
    for (let attempt = 0; attempt < 120 && !callback; attempt++) {
      const skip = page.locator('form[action="/ui/login/mfa/prompt"] button[name="skip"][value="true"]');
      if (await skip.isVisible()) { await skip.click(); continue; }
      const password = page.locator('input[type=password]').first();
      if (!enteredPassword && await password.isVisible()) {
        await password.fill(input.password); enteredPassword = true;
        await page.locator('button[type=submit],input[type=submit]').first().click(); continue;
      }
      const name = page.locator('input[name=loginName],input[name=username],input[autocomplete=username]').first();
      if (!enteredName && await name.isVisible()) {
        await name.fill(input.email); enteredName = true;
        await page.locator('button[type=submit],input[type=submit]').first().click(); continue;
      }
      const next = page.getByRole("button", { name: "Next", exact: true });
      const link = page.getByRole("link", { name: "Next", exact: true });
      if (await next.isVisible()) { await next.click(); continue; }
      if (await link.isVisible()) { await link.click(); continue; }
      await page.waitForTimeout(350);
    }
    stage = "callback-state";
    const result = callback;
    assert.ok(result && result.searchParams.get("state") === started.state,
      "Browser did not return the exact invitation callback state");
    stage = "callback-code";
    const authorizationCode = result.searchParams.get("code");
    assert.ok(authorizationCode && !result.searchParams.has("error"), "Invitation browser authorization denied");
    stage = "rp-invitation-complete";
    const completed = await input.onboarding.complete(authorizationCode, started.state,
      started.state, started.verifier, input.token);
    // A consumed invite must never be accepted again, even with the old code.
    stage = "invite-replay";
    await assert.rejects(input.onboarding.start(input.token, false));
    return completed;
  } catch (error) {
    // Whitelist only fixed application-authored messages; arbitrary
    // Playwright or provider diagnostics can contain passwords and tokens.
    const safeMessages = [
      "Invitation OAuth exchange denied", "Invitation ID token missing",
      "Invitation identity organization is not verified",
      "Invitation identity proof is invalid", "Verified invitation email mismatch",
      "Invalid invitation OAuth callback state",
      "Isolated invitation client unavailable", "OIDC bearer token is invalid",
      "OIDC token client does not match the login", "Ambiguous invitation token audience",
      "OIDC UserInfo endpoint is unavailable", "OIDC UserInfo request failed",
      "OIDC UserInfo subject mismatch", "OIDC JWKS endpoint is unavailable",
      "OIDC identity is not linked to the existing user account",
      "OIDC email belongs to another user", "Invited identity is not active",
      "Active user is required", "InvitationEmailMismatch", "MembershipAlreadyExists",
      "Active tenant membership not found", "Invalid invitation client keys",
    ];
    const reason = error instanceof Error && safeMessages.includes(error.message)
      ? error.message : error instanceof TypeError ? "TypeError"
      : error instanceof Error && error.name === "PrismaClientKnownRequestError"
        ? "database request rejected" : "details withheld";
    throw new Error("Real browser invitation failed: " + stage + " (" + pathCategory() + "; " + reason + ")");
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

export function syntheticInvitation() {
  const suffix = randomBytes(12).toString("hex");
  return { email: "rp537-" + suffix + "@example.test", password: "Test!A1-" + randomBytes(16).toString("hex") };
}
