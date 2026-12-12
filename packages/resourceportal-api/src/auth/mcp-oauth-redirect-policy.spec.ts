import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import {
  emptyMcpOAuthRedirectPolicy,
  isCanonicalPreRegisteredRedirect,
  isLoopbackOAuthRedirect,
  isMcpOAuthRedirectAllowed,
  mcpOAuthRedirectPolicyFromConfig,
  parsePreRegisteredRedirectUris,
} from "./mcp-oauth-redirect-policy";

describe("MCP OAuth redirect policy (#567)", () => {
  const policy = {
    preRegisteredRedirectUris: new Set([
      "https://agent.example.test/api/mcp/oauth/callback",
    ]),
  };

  it("keeps ChatGPT callbacks and accepts exact pre-registered hosted callbacks", () => {
    expect(isMcpOAuthRedirectAllowed(
      "https://chatgpt.com/connector_platform_oauth_redirect", policy)).toBe(true);
    expect(isMcpOAuthRedirectAllowed(
      "https://chat.openai.com/connector/oauth/abc_123", policy)).toBe(true);
    expect(isMcpOAuthRedirectAllowed(
      "https://agent.example.test/api/mcp/oauth/callback", policy)).toBe(true);
  });

  it("accepts native loopback callbacks on any valid port", () => {
    for (const uri of [
      "http://127.0.0.1:53682/callback",
      "https://127.0.0.1:53682/callback",
      "http://[::1]:53682/callback",
      "https://[::1]:53682/oauth/callback/extra",
    ]) {
      expect(isLoopbackOAuthRedirect(uri)).toBe(true);
      expect(isMcpOAuthRedirectAllowed(uri, emptyMcpOAuthRedirectPolicy())).toBe(true);
    }
  });

  it.each([
    "http://127.0.0.1/callback",
    "http://127.0.0.1:0/callback",
    "http://127.0.0.1:65536/callback",
    "http://localhost:53682/callback",
    "http://192.168.1.10:8080/callback",
    "http://127.0.0.1:53682/",
    "http://127.0.0.1:53682/callback#fragment",
    "http://user@127.0.0.1:53682/callback",
    "https://client.example.test/callback",
    "https://*.example.test/callback",
    "https://agent.example.test/api/mcp/oauth/callback/extra",
    "https://agent.example.test/api/mcp/oauth/callback?next=evil",
    "https://agent.example.test/api/mcp/oauth/callback#fragment",
    "https://agent.example.test@evil.test/api/mcp/oauth/callback",
  ])("rejects %s", (uri) => {
    expect(isMcpOAuthRedirectAllowed(uri, policy)).toBe(false);
  });

  it("requires exact string equality for pre-registered entries", () => {
    expect(isCanonicalPreRegisteredRedirect(
      "https://agent.example.test/api/mcp/oauth/callback")).toBe(true);
    for (const uri of [
      "https://agent.example.test",
      "https://agent.example.test/",
      "http://agent.example.test/api/mcp/oauth/callback",
      "https://agent.example.test/api/mcp/oauth/callback#x",
      "https://agent.example.test/api/mcp/oauth/*",
      "not a url",
    ]) {
      expect(isCanonicalPreRegisteredRedirect(uri)).toBe(false);
    }
  });

  it("parses a bounded JSON allowlist and fails closed on malformed input", () => {
    expect(parsePreRegisteredRedirectUris(undefined)).toEqual([]);
    expect(parsePreRegisteredRedirectUris("")).toEqual([]);
    expect(parsePreRegisteredRedirectUris(JSON.stringify([
      "https://agent.example.test/api/mcp/oauth/callback",
      "https://other.example.test/cb",
    ]))).toEqual([
      "https://agent.example.test/api/mcp/oauth/callback",
      "https://other.example.test/cb",
    ]);
    for (const invalid of [
      "not-json",
      JSON.stringify("https://agent.example.test/callback"),
      JSON.stringify([42]),
      JSON.stringify(["https://agent.example.test/callback", "https://agent.example.test/callback"]),
      JSON.stringify(["http://agent.example.test/callback"]),
      JSON.stringify(Array.from({ length: 65 }, (_, i) => `https://x${i}.example.test/cb`)),
    ]) {
      expect(() => parsePreRegisteredRedirectUris(invalid)).toThrow();
    }
  });

  it("turns malformed deployment configuration into an empty default-deny policy", () => {
    const config = {
      get: vi.fn(() => "{bad-json"),
    } as unknown as ConfigService;
    expect(mcpOAuthRedirectPolicyFromConfig(config).preRegisteredRedirectUris.size).toBe(0);
  });
});
