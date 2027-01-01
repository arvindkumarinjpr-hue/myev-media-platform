import { isInternalPeerAddress } from "./client-address";

describe("isInternalPeerAddress", () => {
  it.each([
    ["127.0.0.1", "IPv4 loopback"],
    ["127.255.255.254", "IPv4 loopback, top of /8"],
    ["10.0.0.5", "RFC 1918 10/8"],
    ["172.16.0.1", "RFC 1918 172.16/12, bottom"],
    ["172.18.0.4", "a docker bridge address"],
    ["172.31.255.255", "RFC 1918 172.16/12, top"],
    ["192.168.1.20", "RFC 1918 192.168/16"],
    ["169.254.10.10", "IPv4 link-local"],
    ["100.64.0.1", "RFC 6598 shared address space"],
    ["::1", "IPv6 loopback"],
    ["fc00::1", "IPv6 unique local (fc00::/7)"],
    ["fd12:3456:789a::1", "IPv6 unique local (fd..)"],
    ["fe80::1", "IPv6 link-local"],
    ["fe80::1%eth0", "IPv6 link-local with a zone suffix"],
    ["::ffff:127.0.0.1", "IPv4-mapped loopback (what Node reports for a local IPv4 peer)"],
    ["::ffff:10.0.0.5", "IPv4-mapped private, dotted"],
    ["::FFFF:172.18.0.4", "IPv4-mapped private, upper-case prefix"],
    ["::ffff:a00:5", "IPv4-mapped private, hex notation (10.0.0.5)"],
    ["::ffff:c0a8:114", "IPv4-mapped private, hex notation (192.168.1.20)"],
  ])("treats %s as internal (%s)", (ip) => {
    expect(isInternalPeerAddress(ip)).toBe(true);
  });

  it.each([
    ["8.8.8.8", "public IPv4"],
    ["203.0.113.7", "public IPv4"],
    ["172.15.255.255", "just below 172.16/12"],
    ["172.32.0.1", "just above 172.16/12"],
    ["192.169.0.1", "just above 192.168/16"],
    ["100.63.255.255", "just below 100.64/10"],
    ["100.128.0.1", "just above 100.64/10"],
    ["169.253.0.1", "just below link-local"],
    ["2001:4860:4860::8888", "public IPv6"],
    ["2a00:1450:4001::1", "public IPv6"],
    ["fec0::1", "above fe80::/10"],
    ["::ffff:8.8.8.8", "IPv4-mapped public, dotted"],
    ["::ffff:808:808", "IPv4-mapped public, hex notation (8.8.8.8)"],
  ])("treats %s as a real client address (%s)", (ip) => {
    expect(isInternalPeerAddress(ip)).toBe(false);
  });

  it("treats a missing or unparseable address as internal — an unknown peer must never become a per-client key", () => {
    expect(isInternalPeerAddress(undefined)).toBe(true);
    expect(isInternalPeerAddress(null)).toBe(true);
    expect(isInternalPeerAddress("")).toBe(true);
    expect(isInternalPeerAddress("not-an-ip")).toBe(true);
    expect(isInternalPeerAddress("999.1.1.1")).toBe(true);
  });
});
