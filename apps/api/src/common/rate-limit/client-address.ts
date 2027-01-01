import { BlockList, isIP } from "node:net";

/**
 * Audit remediation (re-audit). Every browser request reaches this API
 * through the Next.js server. Unless that hop forwards the browser's
 * address (and `trust proxy` accepts it), `req.ip` is the web container's
 * own address for EVERY user — so a per-IP limit keyed on it is one
 * bucket shared by the whole user base, and ten junk requests a minute
 * lock everybody out of login.
 *
 * An address in any range below can only be an internal peer (a proxy, a
 * container, the same host): it identifies infrastructure, not a person,
 * and must never be used as a tight per-client rate-limit key.
 */
const INTERNAL_RANGES = new BlockList();
INTERNAL_RANGES.addSubnet("127.0.0.0", 8, "ipv4"); // loopback
INTERNAL_RANGES.addSubnet("10.0.0.0", 8, "ipv4"); // RFC 1918
INTERNAL_RANGES.addSubnet("172.16.0.0", 12, "ipv4"); // RFC 1918 (docker's default bridge networks)
INTERNAL_RANGES.addSubnet("192.168.0.0", 16, "ipv4"); // RFC 1918
INTERNAL_RANGES.addSubnet("169.254.0.0", 16, "ipv4"); // link-local
INTERNAL_RANGES.addSubnet("100.64.0.0", 10, "ipv4"); // RFC 6598 shared address space (overlay / CGNAT-side networks)
INTERNAL_RANGES.addAddress("::1", "ipv6"); // loopback
INTERNAL_RANGES.addSubnet("fc00::", 7, "ipv6"); // unique local
INTERNAL_RANGES.addSubnet("fe80::", 10, "ipv6"); // link-local

/** `::ffff:10.0.0.5` (dotted) or `::ffff:a00:5` (hex) — an IPv4 address carried in IPv6 notation. */
const IPV4_MAPPED_DOTTED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const IPV4_MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

function unwrapIpv4Mapped(address: string): string {
  const dotted = IPV4_MAPPED_DOTTED.exec(address);
  if (dotted) return dotted[1]!;
  const hex = IPV4_MAPPED_HEX.exec(address);
  if (hex) {
    const high = parseInt(hex[1]!, 16);
    const low = parseInt(hex[2]!, 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return address;
}

/**
 * True when `ip` is a loopback, private, or link-local address — i.e. the
 * request's peer is internal infrastructure and no real client address is
 * known. Also true for a missing or unparseable value: "unknown" must be
 * treated like "shared", never used as a per-client key. Pure; IPv4, IPv6
 * and IPv4-mapped IPv6 (both notations) are handled. A zone suffix
 * (`fe80::1%eth0`) is ignored.
 */
export function isInternalPeerAddress(ip: string | undefined | null): boolean {
  if (typeof ip !== "string") return true;
  const address = unwrapIpv4Mapped((ip.trim().split("%")[0] ?? "").toLowerCase());
  const family = isIP(address);
  if (family === 0) return true;
  return INTERNAL_RANGES.check(address, family === 4 ? "ipv4" : "ipv6");
}
