/** Disposable runner only: real browser registration and real invitation callback.
 * Only delivery of the RP invitation link is stubbed; ZITADEL's initialization
 * email is delivered over SMTP to isolated Mailpit. No token or code logging.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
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
  try {
    await page.route(invitationCallback + "**", async route => {
      callback = new URL(route.request().url());
      await route.fulfill({ status: 200, body: "Isolated callback received" });
    });
    await page.goto(started.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.locator('[name=firstname]').fill("RP");
    await page.locator('[name=lastname]').fill("Invitation");
    await page.locator('[name=email]').fill(input.email);
    await page.locator('[name=register-password]').fill(input.password);
    await page.locator('[name=register-password-confirmation]').fill(input.password);
    await page.getByRole("button", { name: "Next", exact: true }).click();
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
    await page.locator('[name=code]').fill(code);
    await page.getByRole("button", { name: "Next", exact: true }).click();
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
    const result = callback;
    assert.ok(result && result.searchParams.get("state") === started.state,
      "Browser did not return the exact invitation callback state");
    const authorizationCode = result.searchParams.get("code");
    assert.ok(authorizationCode && !result.searchParams.has("error"), "Invitation browser authorization denied");
    const completed = await input.onboarding.complete(authorizationCode, started.state,
      started.state, started.verifier, input.token);
    // A consumed invite must never be accepted again, even with the old code.
    await assert.rejects(input.onboarding.start(input.token, false));
    return completed;
  } catch {
    // Playwright diagnostics may contain callback URLs or input values.
    throw new Error("Real browser invitation registration/callback failed (sensitive details withheld)");
  } finally {
    await browser.close();
  }
}

export function syntheticInvitation() {
  const suffix = randomBytes(12).toString("hex");
  return { email: "rp537-" + suffix + "@example.test", password: "Test!A1-" + randomBytes(16).toString("hex") };
}
