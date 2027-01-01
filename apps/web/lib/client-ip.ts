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
 *
 * X-Forwarded-For is the only header read. There used to be a fallback to
 * X-Real-IP when it was absent, but the trust switch is a statement about
 * X-Forwarded-For alone: a proxy that appends that header does not
 * necessarily overwrite X-Real-IP, and when it sets neither, X-Real-IP is
 * simply whatever the client typed.
 */
const IP_PATTERN = /^[0-9a-fA-F:.]{3,45}$/;

export function clientIpHeaders(incoming: Headers): Record<string, string> {
  if (process.env.WEB_TRUST_FORWARDED_FOR !== "true") return {};
  const candidate = incoming.get("x-forwarded-for")?.split(",").pop()?.trim();
  return candidate && IP_PATTERN.test(candidate) ? { "X-Forwarded-For": candidate } : {};
}

const MAX_USER_AGENT_LENGTH = 512;

/**
 * Headers that describe the person behind a request, for calls where the
 * API records them (login, refresh, logout: the session and audit rows).
 * Without the User-Agent every session looked like it belonged to this
 * server's own HTTP client ("node"), which made the device list and the
 * token-reuse audit trail useless for telling sessions apart.
 */
export function clientContextHeaders(incoming: Headers): Record<string, string> {
  // Printable ASCII only: the value is copied into an outgoing header.
  const userAgent = (incoming.get("user-agent") ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, MAX_USER_AGENT_LENGTH);
  return { ...clientIpHeaders(incoming), ...(userAgent ? { "User-Agent": userAgent } : {}) };
}
