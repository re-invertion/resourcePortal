export type TraefikProtocolMode =
  | "HTTP"
  | "HTTPS"
  | "HTTP_AND_HTTPS"
  | "HTTP_REDIRECT_TO_HTTPS";

export type TraefikEndpoint = {
  id: string;
  name: string;
  containerPort: number;
  protocolMode: string;
  domains: Array<{ hostname: string }>;
};

export type TraefikSingleApp = {
  id: string;
  name: string;
  httpEndpoints: TraefikEndpoint[];
};

export type TraefikRoutingOptions = {
  certResolver?: string;
  swarmNetwork?: string;
};

export function protocolModeRequiresTls(protocolMode: string) {
  return protocolMode !== "HTTP";
}

const TRAEFIK_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalizeTraefikId(value: string, label: string) {
  const id = value?.trim().toLowerCase();
  if (!id || !TRAEFIK_UUID_PATTERN.test(id)) {
    throw new Error(`Invalid ${label} id for Traefik routing`);
  }
  return id;
}

/**
 * Traefik objects live in one provider-wide namespace. Display names are only
 * unique inside an App Group, so every managed object must be derived from the
 * immutable Single App and HTTP endpoint UUIDs.
 */
export function traefikEndpointObjectName(
  singleAppId: string,
  endpointId: string,
) {
  return `rp-${normalizeTraefikId(singleAppId, "Single App")}-${normalizeTraefikId(endpointId, "HTTP endpoint")}`;
}

export function renderTraefikLabels(
  singleApp: TraefikSingleApp,
  options: TraefikRoutingOptions = {
    certResolver: process.env.TRAEFIK_CERT_RESOLVER,
  },
) {
  const labels: Record<string, string> = {};

  for (const endpoint of singleApp.httpEndpoints) {
    const serviceName = traefikEndpointObjectName(singleApp.id, endpoint.id);
    const domains = endpoint.domains.map((domain) => domain.hostname);
    if (domains.length === 0) {
      continue;
    }

    labels[`traefik.http.services.${serviceName}.loadbalancer.server.port`] =
      String(endpoint.containerPort);

    const rule = domains.map((domain) => `Host(\`${domain}\`)`).join(" || ");

    switch (endpoint.protocolMode as TraefikProtocolMode) {
      case "HTTP":
        addRouter(labels, `${serviceName}-http`, serviceName, rule, false);
        break;
      case "HTTP_AND_HTTPS":
        addRouter(labels, `${serviceName}-http`, serviceName, rule, false);
        addRouter(
          labels,
          `${serviceName}-https`,
          serviceName,
          rule,
          true,
          options.certResolver,
        );
        break;
      case "HTTP_REDIRECT_TO_HTTPS": {
        const httpRouterName = `${serviceName}-http`;
        const httpsRouterName = `${serviceName}-https`;
        const middlewareName = `${serviceName}-https-redirect`;

        addRouter(labels, httpRouterName, serviceName, rule, false);
        labels[`traefik.http.routers.${httpRouterName}.middlewares`] =
          middlewareName;
        labels[
          `traefik.http.middlewares.${middlewareName}.redirectscheme.scheme`
        ] = "https";
        labels[
          `traefik.http.middlewares.${middlewareName}.redirectscheme.permanent`
        ] = "true";
        addRouter(
          labels,
          httpsRouterName,
          serviceName,
          rule,
          true,
          options.certResolver,
        );
        break;
      }
      case "HTTPS":
      default:
        addRouter(
          labels,
          `${serviceName}-https`,
          serviceName,
          rule,
          true,
          options.certResolver,
        );
        break;
    }
  }

  if (Object.keys(labels).length > 0) {
    labels["traefik.enable"] = "true";
    if (options.swarmNetwork) {
      labels["traefik.swarm.network"] = options.swarmNetwork;
    }
  }

  return Object.keys(labels).length > 0 ? labels : undefined;
}

function addRouter(
  labels: Record<string, string>,
  routerName: string,
  serviceName: string,
  rule: string,
  tls: boolean,
  certResolver?: string,
) {
  labels[`traefik.http.routers.${routerName}.rule`] = rule;
  labels[`traefik.http.routers.${routerName}.service`] = serviceName;

  if (tls) {
    labels[`traefik.http.routers.${routerName}.tls`] = "true";
    if (certResolver) {
      labels[`traefik.http.routers.${routerName}.tls.certresolver`] = certResolver;
    }
  }
}

export function legacyAppGroupIngressNetworkName(appGroupId: string) {
  return `rp-ingress-${appGroupId.toLowerCase()}`;
}


export function hasPublishedHttpRouting(singleApp: TraefikSingleApp) {
  return singleApp.httpEndpoints.some((endpoint) => endpoint.domains.length > 0);
}

export function appGroupNetworkName(appGroupId: string) {
  return `rp-appgroup-${appGroupId.toLowerCase()}`;
}

/** @deprecated compatibility alias for pre-v0.2 call sites/tests. */
export const appGroupPrivateNetworkName = appGroupNetworkName;
