import {describe,it,expect} from "vitest";
import {
  LAN_KEEPALIVE_INTERVAL_MS,lanKeepaliveArgs,lanKeepaliveDue,lanKeepalivePeer,
} from "./remote-lan-l2-keepalive";

describe("Remote LAN node observation keepalive",()=>{
  it("refreshes the Gate FDB before its dynamic entry can age out",()=>{
    expect(lanKeepaliveDue(100_000, undefined)).toBe(true);
    expect(lanKeepaliveDue(100_000, 0)).toBe(true);
    expect(lanKeepaliveDue(100_000, 100_000-LAN_KEEPALIVE_INTERVAL_MS+1)).toBe(false);
    expect(lanKeepaliveDue(100_000, 100_000-LAN_KEEPALIVE_INTERVAL_MS)).toBe(true);
    expect(LAN_KEEPALIVE_INTERVAL_MS).toBeLessThan(300_000);
  });

  it("uses only the authenticated DHCP server or static gateway",()=>{
    expect(lanKeepalivePeer({mode:"DHCP",address:"192.168.60.20",
      dhcpServer:"192.168.60.1"})).toBe("192.168.60.1");
    expect(lanKeepalivePeer({mode:"DHCP",address:"192.168.60.20"})).toBeNull();
    expect(lanKeepalivePeer({mode:"Static",address:"192.168.60.20",
      staticGateway:"192.168.60.1"})).toBe("192.168.60.1");
    expect(lanKeepalivePeer({mode:"Static",address:"192.168.60.20"})).toBeNull();
    expect(lanKeepalivePeer({mode:"DHCP",address:"not-an-address",
      dhcpServer:"192.168.60.1"})).toBeNull();
    expect(lanKeepalivePeer({mode:"DHCP",address:"192.168.60.20",
      dhcpServer:"not-an-address"})).toBeNull();
  });

  it("builds a bounded gratuitous ARP inside the application namespace",()=>{
    expect(lanKeepaliveArgs("/host/proc/42/ns/net","rp-a-12345678",
      "192.168.60.20","192.168.60.1")).toEqual([
      "--net=/host/proc/42/ns/net","--","/bin/busybox","arping",
      "-q","-U","-c","1","-w","1","-I","rp-a-12345678",
      "-s","192.168.60.20","192.168.60.1",
    ]);
  });
});
