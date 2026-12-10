import { describe, expect, it } from "vitest";
import {
  appGroupNetworkName,
  legacyAppGroupIngressNetworkName,
  hasPublishedHttpRouting,
  protocolModeRequiresTls,
  renderTraefikLabels,
  traefikEndpointObjectName,
} from "./traefik-routing";

const APP_ID = "11111111-1111-4111-8111-111111111111";
const ENDPOINT_ID = "22222222-2222-4222-8222-222222222222";
const OBJECT = `rp-${APP_ID}-${ENDPOINT_ID}`;

function render(protocolMode: string, certResolver?: string) {
  return renderTraefikLabels(
    {
      id: APP_ID,
      name: "web",
      httpEndpoints: [
        {
          id: ENDPOINT_ID,
          name: "public",
          containerPort: 8080,
          protocolMode,
          domains: [{ hostname: "app.example.com" }],
        },
      ],
    },
    { certResolver },
  );
}

function routingKeys(labels: Record<string, string> | undefined) {
  return Object.keys(labels ?? {}).filter((key) => key !== "traefik.enable");
}

describe("protocolModeRequiresTls", () => {
  it("requires TLS for every protocol mode except HTTP", () => {
    expect(protocolModeRequiresTls("HTTP")).toBe(false);
    expect(protocolModeRequiresTls("HTTPS")).toBe(true);
    expect(protocolModeRequiresTls("HTTP_AND_HTTPS")).toBe(true);
    expect(protocolModeRequiresTls("HTTP_REDIRECT_TO_HTTPS")).toBe(true);
  });
});

describe("traefikEndpointObjectName", () => {
  it("normalizes immutable UUIDs", () => {
    expect(traefikEndpointObjectName(APP_ID.toUpperCase(), ENDPOINT_ID)).toBe(
      OBJECT,
    );
  });

  it("fails closed when an immutable UUID is missing or malformed", () => {
    expect(() => traefikEndpointObjectName("web", ENDPOINT_ID)).toThrow(
      "Invalid Single App id for Traefik routing",
    );
    expect(() => traefikEndpointObjectName(APP_ID, "public")).toThrow(
      "Invalid HTTP endpoint id for Traefik routing",
    );
  });
});

describe("renderTraefikLabels", () => {
  it("renders an HTTP-only router without TLS resolver", () => {
    expect(render("HTTP", "letsencrypt")).toMatchObject({
      [`traefik.http.services.${OBJECT}.loadbalancer.server.port`]: "8080",
      [`traefik.http.routers.${OBJECT}-http.rule`]:
        "Host(`app.example.com`)",
      [`traefik.http.routers.${OBJECT}-http.service`]: OBJECT,
    });
    expect(render("HTTP", "letsencrypt")).not.toHaveProperty(
      `traefik.http.routers.${OBJECT}-http.tls`,
    );
    expect(render("HTTP", "letsencrypt")).not.toHaveProperty(
      `traefik.http.routers.${OBJECT}-http.tls.certresolver`,
    );
  });

  it("renders an HTTPS-only router with certificate resolver", () => {
    expect(render("HTTPS", "letsencrypt")).toMatchObject({
      [`traefik.http.routers.${OBJECT}-https.rule`]:
        "Host(`app.example.com`)",
      [`traefik.http.routers.${OBJECT}-https.service`]: OBJECT,
      [`traefik.http.routers.${OBJECT}-https.tls`]: "true",
      [`traefik.http.routers.${OBJECT}-https.tls.certresolver`]:
        "letsencrypt",
    });
  });

  it("renders separate HTTP and HTTPS routers with resolver only on HTTPS", () => {
    expect(render("HTTP_AND_HTTPS", "letsencrypt")).toMatchObject({
      [`traefik.http.routers.${OBJECT}-http.rule`]:
        "Host(`app.example.com`)",
      [`traefik.http.routers.${OBJECT}-http.service`]: OBJECT,
      [`traefik.http.routers.${OBJECT}-https.rule`]:
        "Host(`app.example.com`)",
      [`traefik.http.routers.${OBJECT}-https.service`]: OBJECT,
      [`traefik.http.routers.${OBJECT}-https.tls`]: "true",
      [`traefik.http.routers.${OBJECT}-https.tls.certresolver`]:
        "letsencrypt",
    });
    expect(render("HTTP_AND_HTTPS", "letsencrypt")).not.toHaveProperty(
      `traefik.http.routers.${OBJECT}-http.tls.certresolver`,
    );
  });

  it("renders HTTP to HTTPS redirect and a TLS router with resolver", () => {
    expect(render("HTTP_REDIRECT_TO_HTTPS", "letsencrypt")).toMatchObject({
      [`traefik.http.routers.${OBJECT}-http.rule`]:
        "Host(`app.example.com`)",
      [`traefik.http.routers.${OBJECT}-http.service`]: OBJECT,
      [`traefik.http.routers.${OBJECT}-http.middlewares`]:
        `${OBJECT}-https-redirect`,
      [`traefik.http.middlewares.${OBJECT}-https-redirect.redirectscheme.scheme`]:
        "https",
      [`traefik.http.middlewares.${OBJECT}-https-redirect.redirectscheme.permanent`]:
        "true",
      [`traefik.http.routers.${OBJECT}-https.rule`]:
        "Host(`app.example.com`)",
      [`traefik.http.routers.${OBJECT}-https.service`]: OBJECT,
      [`traefik.http.routers.${OBJECT}-https.tls`]: "true",
      [`traefik.http.routers.${OBJECT}-https.tls.certresolver`]:
        "letsencrypt",
    });
  });

  it("does not invent a certificate resolver when none is configured", () => {
    expect(render("HTTPS")).not.toHaveProperty(
      `traefik.http.routers.${OBJECT}-https.tls.certresolver`,
    );
  });

  it("does not publish an endpoint without a domain", () => {
    const app = {
      id: APP_ID,
      name: "web",
      httpEndpoints: [
        {
          id: ENDPOINT_ID,
          name: "internal",
          containerPort: 8080,
          protocolMode: "HTTP",
          domains: [],
        },
      ],
    };
    expect(hasPublishedHttpRouting(app)).toBe(false);
    expect(renderTraefikLabels(app, { swarmNetwork: "rp-ingress-test" })).toBeUndefined();
  });

  it("renders every endpoint and domain under its own immutable object", () => {
    const labels = renderTraefikLabels({
      id: APP_ID,
      name: "web",
      httpEndpoints: [
        {
          id: ENDPOINT_ID,
          name: "public",
          containerPort: 8080,
          protocolMode: "HTTP_AND_HTTPS",
          domains: [
            { hostname: "app.example.com" },
            { hostname: "www.example.com" },
          ],
        },
        {
          id: "33333333-3333-4333-8333-333333333333",
          name: "public",
          containerPort: 9090,
          protocolMode: "HTTP",
          domains: [{ hostname: "api.example.com" }],
        },
      ],
    });

    expect(
      labels[`traefik.http.services.${OBJECT}.loadbalancer.server.port`],
    ).toBe("8080");
    expect(labels[`traefik.http.routers.${OBJECT}-https.rule`]).toBe(
      "Host(`app.example.com`) || Host(`www.example.com`)",
    );
    expect(
      labels[
        "traefik.http.services.rp-11111111-1111-4111-8111-111111111111-33333333-3333-4333-8333-333333333333.loadbalancer.server.port"
      ],
    ).toBe("9090");
    expect(
      labels[
        "traefik.http.routers.rp-11111111-1111-4111-8111-111111111111-33333333-3333-4333-8333-333333333333-http.rule"
      ],
    ).toBe("Host(`api.example.com`)");
  });

  it("keeps identical display names isolated by immutable IDs", () => {
    const first = renderTraefikLabels({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "web",
      httpEndpoints: [{
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        name: "public",
        containerPort: 8080,
        protocolMode: "HTTP_REDIRECT_TO_HTTPS",
        domains: [{ hostname: "first.example.com" }],
      }],
    });
    const second = renderTraefikLabels({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      name: "web",
      httpEndpoints: [{
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        name: "public",
        containerPort: 8080,
        protocolMode: "HTTP_REDIRECT_TO_HTTPS",
        domains: [{ hostname: "second.example.com" }],
      }],
    });

    expect(routingKeys(first).filter((key) => routingKeys(second).includes(key))).toEqual([]);
  });

  it("does not collide when app/endpoint display-name concatenation is ambiguous", () => {
    const first = renderTraefikLabels({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "foo-bar",
      httpEndpoints: [{
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        name: "web",
        containerPort: 8080,
        protocolMode: "HTTPS",
        domains: [{ hostname: "first.example.com" }],
      }],
    });
    const second = renderTraefikLabels({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      name: "foo",
      httpEndpoints: [{
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        name: "bar-web",
        containerPort: 8080,
        protocolMode: "HTTPS",
        domains: [{ hostname: "second.example.com" }],
      }],
    });

    expect(routingKeys(first).filter((key) => routingKeys(second).includes(key))).toEqual([]);
    expect(routingKeys(first).join("\n")).not.toContain("foo-bar-web");
    expect(routingKeys(second).join("\n")).not.toContain("foo-bar-web");
  });

  it("keeps routing identifiers stable when display names change", () => {
    const base = {
      id: APP_ID,
      httpEndpoints: [{
        id: ENDPOINT_ID,
        containerPort: 8080,
        protocolMode: "HTTP_AND_HTTPS",
        domains: [{ hostname: "app.example.com" }],
      }],
    };
    const before = renderTraefikLabels({ ...base, name: "old-name", httpEndpoints: [{ ...base.httpEndpoints[0], name: "old-endpoint" }] });
    const after = renderTraefikLabels({ ...base, name: "new-name", httpEndpoints: [{ ...base.httpEndpoints[0], name: "new-endpoint" }] });

    expect(routingKeys(before)).toEqual(routingKeys(after));
  });

  it("keeps every protocol mode in a disjoint namespace", () => {
    const modes = ["HTTP", "HTTPS", "HTTP_AND_HTTPS", "HTTP_REDIRECT_TO_HTTPS"];
    const keys = modes.map((protocolMode, index) =>
      routingKeys(renderTraefikLabels({
        id: APP_ID,
        name: "web",
        httpEndpoints: [{
          id: `2222222${index}-2222-4222-8222-222222222222`,
          name: "public",
          containerPort: 8080,
          protocolMode,
          domains: [{ hostname: "app.example.com" }],
        }],
      })),
    );

    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        expect(keys[i].filter((key) => keys[j].includes(key))).toEqual([]);
      }
    }
  });

  it("uses one deterministic App Group network and retains the legacy name only for upgrade compatibility", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(appGroupNetworkName(id)).toBe(`rp-appgroup-${id}`);
    expect(legacyAppGroupIngressNetworkName(id)).toBe(`rp-ingress-${id}`);
  });
});
