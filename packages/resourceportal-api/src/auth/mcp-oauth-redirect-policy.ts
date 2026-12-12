import { ConfigService } from "@nestjs/config";

/**
 * Explicit redirect policy shared by the RP tenant MCP authorization server
 * and the RP Admin MCP DCR proxy. Default deny: a redirect URI is accepted
 * only when it is an exact configured pre-registration, a ChatGPT connector
 * callback, or a native-client loopback callback. No wildcards, suffixes,
 * userinfo, fragments or non-loopback HTTP are accepted.
 */
export type McpOAuthRedirectPolicy = {
  preRegisteredRedirectUris: ReadonlySet<string>;
};

export const MCP_OAUTH_REDIRECT_MAX_LENGTH = 1000;
const maxRedirectLength = MCP_OAUTH_REDIRECT_MAX_LENGTH;
const maxPreRegisteredRedirects = 64;
const loopbackHosts = new Set(["127.0.0.1", "[::1]"]);

export function emptyMcpOAuthRedirectPolicy(): McpOAuthRedirectPolicy {
  return { preRegisteredRedirectUris: new Set() };
}

/**
 * Deployment-provided exact redirect allowlist. The environment value is a
 * JSON array of absolute URI strings, e.g.
 * `["https://agent.example.com/api/mcp/oauth/callback"]`.
 * Invalid configuration throws so startup validation can fail closed.
 */
export function parsePreRegisteredRedirectUris(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS must be a JSON array of URI strings");
  }
  if (!Array.isArray(parsed) || parsed.length > maxPreRegisteredRedirects) {
    throw new Error("RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS must be a bounded JSON array");
  }
  const unique = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== "string" || !isCanonicalPreRegisteredRedirect(entry)) {
      throw new Error("RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS contains an invalid redirect URI");
    }
    if (unique.has(entry)) {
      throw new Error("RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS contains a duplicate redirect URI");
    }
    unique.add(entry);
  }
  return [...unique];
}

export function mcpOAuthRedirectPolicyFromConfig(
  config: ConfigService,
): McpOAuthRedirectPolicy {
  try {
    return {
      preRegisteredRedirectUris: new Set(parsePreRegisteredRedirectUris(
        config.get<string>("RP_MCP_OAUTH_PRE_REGISTERED_REDIRECT_URIS"),
      )),
    };
  } catch {
    // A malformed allowlist must not become an implicit empty/allow-all
    // policy. Callers then reject every non-built-in redirect.
    return emptyMcpOAuthRedirectPolicy();
  }
}

export function isMcpOAuthRedirectAllowed(
  raw: unknown,
  policy: McpOAuthRedirectPolicy,
): boolean {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > maxRedirectLength) {
    return false;
  }
  return policy.preRegisteredRedirectUris.has(raw) ||
    isChatGptOAuthRedirect(raw) ||
    isLoopbackOAuthRedirect(raw);
}

/** Exact-match pre-registered URI: HTTPS hosted client, or HTTP(S) loopback. */
export function isCanonicalPreRegisteredRedirect(raw: string): boolean {
  if (raw.length < 1 || raw.length > maxRedirectLength ||
      /\s/.test(raw) || raw.includes("*") ||
      [...raw].some(char => {
        const code = char.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash ||
      !url.pathname.startsWith("/") || url.pathname === "/") return false;
  if (url.protocol === "https:") return Boolean(url.hostname);
  if (url.protocol === "http:") return isLoopbackHost(url);
  return false;
}

/**
 * Native/public MCP clients may use a random loopback port. The authorization
 * server still requires PKCE S256 and an exact registered redirect_uri, so a
 * loopback redirect cannot be used to exfiltrate another user's code.
 */
export function isLoopbackOAuthRedirect(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length > maxRedirectLength) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") ||
      !isLoopbackHost(url) || url.username || url.password ||
      url.hash || !url.pathname.startsWith("/") ||
      url.pathname === "/") return false;
  return true;
}

function isLoopbackHost(url: URL): boolean {
  if (!loopbackHosts.has(url.hostname) || !url.port) return false;
  const port = Number(url.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Legacy exact ChatGPT connector callbacks. Kept for existing connections. */
export function isChatGptOAuthRedirect(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password ||
        url.port || url.search || url.hash ||
        !["chatgpt.com", "chat.openai.com"].includes(url.hostname)) return false;
    return url.pathname === "/connector_platform_oauth_redirect" ||
      /^\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname);
  } catch {
    return false;
  }
}
