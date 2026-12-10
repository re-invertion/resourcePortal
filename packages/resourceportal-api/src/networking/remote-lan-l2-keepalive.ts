export const LAN_KEEPALIVE_INTERVAL_MS = 60_000;

const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function lanKeepaliveDue(now: number, last: number | undefined): boolean {
  return last === undefined || !Number.isSafeInteger(last) || last <= 0 ||
    now - last >= LAN_KEEPALIVE_INTERVAL_MS;
}

/**
 * Return the on-link peer used for a gratuitous ARP. The packet only needs to
 * leave the RP endpoint so the Gate can learn the authorized MAC; no reply is
 * required. A malformed or absent proof must not produce a probe.
 */
export function lanKeepalivePeer(proof: {
  mode: "DHCP" | "Static"; address: string;
  dhcpServer?: string; staticGateway?: string;
}): string | null {
  if (!ipv4.test(proof.address)) return null;
  const peer = proof.mode === "DHCP" ? proof.dhcpServer : proof.staticGateway;
  return typeof peer === "string" && ipv4.test(peer) ? peer : null;
}

export function lanKeepaliveArgs(
  namespace: string, device: string, address: string, peer: string,
): string[] {
  return ["--net=" + namespace, "--", "/bin/busybox", "arping",
    "-q", "-U", "-c", "1", "-w", "1", "-I", device, "-s", address, peer];
}
