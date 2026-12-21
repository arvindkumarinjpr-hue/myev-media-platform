/**
 * Audit remediation — the browser never talks to the API directly; every
 * call is made by this server, so the API saw one address (this server's)
 * for every user and its per-IP login rate limit was really one global
 * bucket.
 *
 * When this app runs behind a reverse proxy that sets X-Forwarded-For
 * (WEB_TRUST_FORWARDED_FOR=true), the client address is the RIGHTMOST
 * entry — the one appended by that trusted proxy; anything further left
 * is client-supplied and never used. It is passed to the API as a
 * single-value X-Forwarded-For, which the API only honours from a
 * private-network peer (see apps/api main.ts `trust proxy`).
 *
 * Off by default: without a trusted proxy in front, the header is
 * whatever the client sent, and forwarding it would let anyone pick their
 * own rate-limit bucket. The API's per-account limit still applies then.
 */
const IP_PATTERN = /^[0-9a-fA-F:.]{3,45}$/;

export function clientIpHeaders(incoming: Headers): Record<string, string> {
  if (process.env.WEB_TRUST_FORWARDED_FOR !== "true") return {};
  const forwarded = incoming.get("x-forwarded-for");
  const candidate = forwarded ? forwarded.split(",").pop()?.trim() : incoming.get("x-real-ip")?.trim();
  return candidate && IP_PATTERN.test(candidate) ? { "X-Forwarded-For": candidate } : {};
}
