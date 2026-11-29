/** Disposable runner only: real browser registration and real invitation callback.
 * Only delivery of the RP invitation link is stubbed; ZITADEL's initialization
 * email is delivered over SMTP to isolated Mailpit. No token or code logging.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import fastifyCookie from "@fastify/cookie";
import { chromium } from "playwright";
import { TenantInvitationOnboardingService } from "../src/tenants/tenant-invitation-onboarding.service";
import { TenantInvitationsController } from "../src/tenants/tenants.controller";
import { TenantsService } from "../src/tenants/tenants.service";
import { AuthSessionService } from "../src/auth/auth-session.service";
import { TenantOidcService } from "../src/tenant-oidc/tenant-oidc.service";

export const invitationCallback = "https://localhost:8768/api/invitations/onboard/callback";

export async function registerInvitedHuman(input: {
  onboarding: TenantInvitationOnboardingService;
  tenants: TenantsService;
  sessions: AuthSessionService;
  readiness: TenantOidcService;
  token: string;
  email: string;
  password: string;
  loginVersion?: "v1" | "v2";
}) {
  assert.equal(process.env.TENANT_OIDC_E2E_ISOLATED, "true");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.match(input.email, /^rp537-[a-f0-9]+@example\.test$/);
  assert.equal(input.sessions.isCookieSecure(), true);
  const loginV2 = input.loginVersion === "v2";
  if (loginV2) assert.equal(process.env.RP_LOGIN_V2_E2E_ISOLATED, "true");
  const v2Base = "/ui/v2/login";
  const atV2 = (url: URL, route: string) => url.origin === "https://localhost:8443" &&
    url.pathname === v2Base + route;
  const callbackUrl = new URL(invitationCallback);
  const startUrl = new URL("/api/invitations/onboard/start", callbackUrl);
  startUrl.searchParams.set("token", input.token);
  startUrl.searchParams.set("register", "true");
  const cookieNames = ["rp_invite_oauth_state", "rp_invite_oauth_verifier", "rp_invite_oauth_token"];
  // Use the real Nest controller, Fastify router and production cookie plugin
  // with an ephemeral signing key. Only the public onboarding endpoints are
  // exposed by this isolated application; the rest of the RP bootstrap is
  // deliberately not simulated.
  @Module({
    controllers: [TenantInvitationsController],
    providers: [
      { provide: TenantsService, useValue: input.tenants },
      { provide: TenantInvitationOnboardingService, useValue: input.onboarding },
      { provide: AuthSessionService, useValue: input.sessions },
      { provide: TenantOidcService, useValue: input.readiness },
    ],
  })
  class IsolatedOnboardingModule {}
  const app = await NestFactory.create<NestFastifyApplication>(
    IsolatedOnboardingModule,
    new FastifyAdapter({ logger: false, https: {
      cert: readFileSync("../../var/federation/zitadel/tls/issuer.crt"),
      key: readFileSync("../../var/federation/zitadel/tls/issuer.key"),
    } }), { logger: false, abortOnError: false },
  );
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let stage = "callback-listener";
  let callback: URL | undefined;
  let callbackStatus: number | undefined;
  let expectedState: string | null = null;
  let lastPath = "other";
  const pathCategory = () => lastPath;
  try {
    await app.register(fastifyCookie, { secret: randomBytes(32).toString("base64url") });
    app.setGlobalPrefix("api");
    app.getHttpAdapter().getInstance().addHook("onRequest", (request, reply, done) => {
      const path = new URL(request.url, callbackUrl).pathname;
      if (request.method !== "GET" || ![startUrl.pathname, callbackUrl.pathname].includes(path)) {
        void reply.code(404).send();
        return;
      }
      done();
    });
    await app.listen(8768, "127.0.0.1");
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.on("response", response => {
      const url = new URL(response.url());
      if (url.origin !== callbackUrl.origin) return;
      if (url.pathname === startUrl.pathname && response.status() === 302) {
        const location = response.headers().location;
        if (location) {
          const destination = new URL(location);
          if (destination.origin === "https://localhost:8443") expectedState = destination.searchParams.get("state");
        }
      }
      if (url.pathname === callbackUrl.pathname) {
        callback = url;
        callbackStatus = response.status();
      }
    });
    const assertCleared = async () => {
      const cookies = await context.cookies([invitationCallback]);
      assert.ok(!cookies.some(cookie => cookieNames.includes(cookie.name)), "Invitation cookies were not cleared");
    };
    const begin = async () => {
      const response = await context.request.get(startUrl.toString(), { maxRedirects: 0 });
      assert.equal(response.status(), 302, "Invitation start did not redirect");
      const location = response.headers().location;
      assert.ok(location, "Invitation start did not return authorization location");
      const destination = new URL(location);
      assert.equal(destination.origin, "https://localhost:8443");
      const state = destination.searchParams.get("state");
      assert.ok(state, "Invitation start omitted state");
      const cookies = await context.cookies([invitationCallback]);
      for (const name of cookieNames) {
        const cookie = cookies.find(row => row.name === name);
        assert.ok(cookie?.httpOnly && cookie.secure && cookie.sameSite === "Lax" &&
          cookie.path === "/api/invitations/onboard", "Missing secure invitation cookie attributes");
        assert.ok(cookie.expires > Date.now() / 1000 && cookie.expires <= Date.now() / 1000 + 610,
          "Invitation cookie expiry is not bounded");
      }
      return state;
    };
    const rejectCallback = async (state: string) => {
      const url = new URL(callbackUrl);
      url.searchParams.set("code", "invalid-isolated-code");
      url.searchParams.set("state", state);
      const response = await context.request.get(url.toString(), { maxRedirects: 0 });
      assert.equal(response.status(), 401, "Invalid callback was not rejected by production controller");
      await assertCleared();
    };
    stage = "http-negative-state-cookie";
    await begin();
    await rejectCallback("incorrect-state");
    const noCookieState = await begin();
    await context.clearCookies();
    await rejectCallback(noCookieState);
    const tamperedState = await begin();
    const cookie = (await context.cookies([invitationCallback])).find(row => row.name === cookieNames[1]);
    assert.ok(cookie);
    await context.addCookies([{ ...cookie, value: cookie.value + "tampered" }]);
    await rejectCallback(tamperedState);
    console.log("PASS: SEC-03 real HTTP callback rejects wrong state, absent and tampered signed cookies; cookies cleared");
    stage = "registration-form";
    await page.goto(startUrl.toString(), { waitUntil: "domcontentloaded", timeout: 45_000 });
    assert.ok(expectedState, "Browser start did not receive authorization state");
    assert.equal(new URL(page.url()).origin, "https://localhost:8443");
    const originalCookies = (await context.cookies([invitationCallback])).filter(cookie => cookieNames.includes(cookie.name));
    assert.equal(originalCookies.length, 3, "Browser did not retain the three signed invitation cookies");
    if (loginV2) {
      // Pinned v4.19.5 Login V2 acceptance test IDs. Do not construct a
      // registration URL, override the org, or fall back to Login V1.
      await page.waitForURL(url => atV2(url, "/register"), { timeout: 30_000 });
      assert.equal(new URL(page.url()).searchParams.get("organization"), process.env.ZITADEL_ORGANIZATION_ID,
        "Login V2 did not carry the configured owner organization from the authorization request");
      assert.ok(new URL(page.url()).searchParams.get("requestId"), "Login V2 lost the OAuth request");
      lastPath = "v2-register";
      await page.getByTestId("firstname-text-input").fill("RP");
      await page.getByTestId("lastname-text-input").fill("Invitation");
      await page.getByTestId("email-text-input").fill(input.email);
      const passwordRadio = page.getByTestId("password-radio");
      if (await passwordRadio.isVisible()) await passwordRadio.click();
      for (const id of ["privacy-policy-checkbox", "tos-checkbox"]) {
        const checkbox = page.getByTestId(id);
        if (await checkbox.isVisible()) await checkbox.check();
      }
      await page.getByTestId("submit-button").click();
      await page.waitForURL(url => atV2(url, "/register/password"), { timeout: 30_000 });
      lastPath = "v2-register-password";
      await page.getByTestId("password-text-input").fill(input.password);
      await page.getByTestId("password-confirm-text-input").fill(input.password);
      await page.getByTestId("submit-button").click();
      await page.waitForURL(url => atV2(url, "/verify"), { timeout: 30_000 });
      lastPath = "v2-verify";
      assert.equal(new URL(page.url()).searchParams.get("organization"), process.env.ZITADEL_ORGANIZATION_ID);
      assert.equal(new URL(page.url()).searchParams.get("codeSent"), "true", "Login V2 did not confirm sending verification mail");
      assert.equal(callback, undefined, "Unverified registration unexpectedly reached the RP callback");
    } else {
      await page.locator('[name=firstname]').fill("RP");
      await page.locator('[name=lastname]').fill("Invitation");
      await page.locator('[name=email]').fill(input.email);
      await page.locator('[name=register-password]').fill(input.password);
      await page.locator('[name=register-password-confirmation]').fill(input.password);
      await page.getByRole("button", { name: "Next", exact: true }).click();
    }
    stage = "email-delivery";
    let code: string | null = null;
    const mail = "http://127.0.0.1:8025";
    for (let attempt = 0; attempt < 60 && !code; attempt++) {
      const result = await fetch(mail + "/api/v1/search?query=" + encodeURIComponent("to:" + input.email), {
        signal: AbortSignal.timeout(5_000), redirect: "error",
      });
      if (result.ok) {
        const list = await result.json() as { messages?: Array<{ ID: string }> };
        // A provider may emit an initial message and then a dedicated
        // Login V2 verification message. Only the latter is acceptable in
        // V2 mode, not a stale Login V1 code or an administrative bypass.
        for (const row of (list.messages ?? []).slice(0, 10)) {
          const message = await fetch(mail + "/api/v1/message/" + encodeURIComponent(row.ID), {
            signal: AbortSignal.timeout(5_000), redirect: "error",
          });
          assert.ok(message.ok, "Isolated initialization message unavailable");
          const body = await message.json() as { Text?: string; HTML?: string };
          for (const candidate of [body.Text, body.HTML].filter(Boolean).join(" ").match(/https?:\/\/[^\s)"<>]+/g) ?? []) {
            try {
              const link = new URL(candidate.replace(/&amp;/g, "&"));
              // v4.19.5 getPublicHostWithProtocol deliberately emits HTTP
              // for localhost, even behind our disposable HTTPS router.
              // Never navigate to the mail URL: extract only the code for the
              // exact current request and enter it into the real HTTPS UI.
              const current = new URL(page.url());
              const validV2Link = loginV2 &&
                ["https://localhost:8443", "http://localhost:8443"].includes(link.origin) &&
                link.pathname === v2Base + "/verify" && !link.username && !link.password &&
                link.searchParams.get("organization") === process.env.ZITADEL_ORGANIZATION_ID &&
                Boolean(current.searchParams.get("requestId")) &&
                link.searchParams.get("requestId") === current.searchParams.get("requestId");
              if (link.searchParams.has("code") &&
                  (loginV2 ? validV2Link : link.origin === "https://localhost:8443")) {
                code = link.searchParams.get("code");
                break;
              }
            } catch { /* Ignore non-URL mail text. */ }
          }
          if (code) break;
          if (!loginV2) break;
        }
      }
      if (!code) await page.waitForTimeout(1000);
    }
    assert.ok(code, "No real ZITADEL initialization code delivered");
    stage = "email-verification";
    if (loginV2) {
      assert.ok(atV2(new URL(page.url()), "/verify"), "Login V2 verification route was lost");
      await page.getByTestId("code-text-input").fill(code);
      await page.getByTestId("submit-button").click();
    } else {
      await page.locator('[name=code]').fill(code);
      await page.getByRole("button", { name: "Next", exact: true }).click();
    }
    stage = "browser-callback";
    let enteredName = false;
    let enteredPassword = false;
    for (let attempt = 0; attempt < 120 && !callback; attempt++) {
      if (loginV2) {
        const current = new URL(page.url());
        if (current.origin === callbackUrl.origin && current.pathname === callbackUrl.pathname) {
          await page.waitForTimeout(350);
          continue;
        }
        assert.ok(current.origin === "https://localhost:8443" && current.pathname.startsWith(v2Base + "/"),
          "Login V2 fell back to another frontend before RP callback");
        const proceed = page.getByTestId("continue-button");
        if (atV2(current, "/verify/success") && await proceed.isVisible()) {
          await proceed.click();
          continue;
        }
        await page.waitForTimeout(350);
        continue;
      }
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
      const current = new URL(page.url());
      lastPath = current.origin === callbackUrl.origin ? "callback" : current.origin === "https://localhost:8443" ? "issuer" : "other";
      await page.waitForTimeout(350);
    }
    stage = "callback-state";
    const result = callback;
    assert.ok(result && result.searchParams.get("state") === expectedState,
      "Browser did not return the exact invitation callback state");
    assert.ok(result.searchParams.get("code") && !result.searchParams.has("error"),
      "Invitation browser authorization denied");
    stage = "rp-http-invitation-complete";
    assert.equal(callbackStatus, 202, "Production invitation controller did not return pending provisioning");
    await page.waitForURL(url => url.origin === callbackUrl.origin && url.pathname === callbackUrl.pathname);
    assert.ok((await page.locator("body").innerText()).includes("still being provisioned"),
      "Pending provisioning HTTP response missing");
    await assertCleared();
    // The controller must issue no ordinary RP session cookie.
    const rpSessionNames = [input.sessions.getSessionCookieName(), input.sessions.getCsrfCookieName()];
    assert.ok(!(await context.cookies([invitationCallback])).some(cookie => rpSessionNames.includes(cookie.name)),
      "Invitation callback issued an unexpected RP session cookie");
    stage = "invite-replay";
    const replay = await context.request.get(result.toString(), { maxRedirects: 0 });
    assert.equal(replay.status(), 401, "Consumed callback replay was not rejected");
    // Replay with the original valid signed cookies as well, not merely
    // missing-cookie rejection. The invite is already consumed in real DB.
    await context.addCookies(originalCookies);
    const signedReplay = await context.request.get(result.toString(), { maxRedirects: 0 });
    assert.equal(signedReplay.status(), 403, "Consumed invitation accepted a replay with original signed cookies");
    await assertCleared();
    const consumed = await context.request.get(startUrl.toString(), { maxRedirects: 0 });
    assert.equal(consumed.status(), 403, "Consumed invitation was reusable");
    console.log("PASS: SEC-03 actual production HTTP invitation controller accepts pending, clears cookies and rejects replay");
    if (loginV2) console.log("PASS: SEC-03 Login V2 registration and SMTP verification reached the actual RP invitation HTTP callback without Login V1 fallback");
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
    await browser?.close();
    await app.close();
  }
}

export function syntheticInvitation() {
  const suffix = randomBytes(12).toString("hex");
  return { email: "rp537-" + suffix + "@example.test", password: "Test!A1-" + randomBytes(16).toString("hex") };
}
