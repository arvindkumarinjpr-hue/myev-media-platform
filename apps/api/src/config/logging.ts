/**
 * Module 6 Phase 6.5-A — the redaction contract for the API's structured
 * request/response logs (nestjs-pino / pino-http).
 *
 * `pino-std-serializers` logs `req.headers` (Node lower-cases every
 * incoming header name) and `res.headers` = `res.getHeaders()` (also
 * lower-cased). These three paths therefore match regardless of how a
 * client or Express cased the header. Each whole value is replaced with
 * `LOG_REDACT_CENSOR` — never a prefix/suffix, never the length. Nothing
 * else about a log line is affected (request_id, correlation_id, method,
 * url, status, latency, and every non-sensitive header still log
 * normally). This governs only what is logged; it does not touch cookie
 * flags, the refresh flow, session semantics or access-token handling.
 */
export const LOG_REDACT_CENSOR = "[REDACTED]";

export function logRedactPaths(): string[] {
  return [
    // Request: the caller's bearer token and its raw Cookie header
    // (which carries the httpOnly refresh_token).
    "req.headers.authorization",
    "req.headers.cookie",
    // Response: the Set-Cookie header set by auth login / refresh, whose
    // value is the plaintext refresh token. Bracket notation because the
    // key contains a hyphen; a plain (non-wildcard) path redacts the
    // whole value whether it is a string or an array of strings.
    'res.headers["set-cookie"]',
  ];
}

export function logRedactOptions(): { paths: string[]; censor: string; remove: boolean } {
  return { paths: logRedactPaths(), censor: LOG_REDACT_CENSOR, remove: false };
}

/**
 * Audit remediation (re-audit): query parameters whose VALUE is a secret.
 * `redact` above only covers headers, but the request line is logged too,
 * and the publishing OAuth routes carry the provider's one-time
 * authorization `code`, the CSRF `state` and the `discoveryToken` in the
 * query string — all of which were written to the request log verbatim.
 * Compared case-insensitively.
 */
const SENSITIVE_QUERY_PARAMS = new Set(["code", "state", "discoverytoken", "token", "access_token"]);

function isSensitiveQueryParam(rawName: string): boolean {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName.replace(/\+/g, " "));
  } catch {
    // A malformed escape cannot be a parameter name the app would read;
    // compare the raw text.
  }
  return SENSITIVE_QUERY_PARAMS.has(name.toLowerCase());
}

/**
 * Replaces the value of every sensitive query parameter in `url` with
 * LOG_REDACT_CENSOR. Pure string work on the query part only — the path,
 * the parameter names, their order, every non-sensitive value and any
 * fragment are returned byte-for-byte, so the log line stays useful. Works
 * on a path-only URL ("/a?code=x") or an absolute one.
 */
export function scrubUrlSecrets(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return url;
  const fragmentStart = url.indexOf("#", queryStart);
  const query = url.slice(queryStart + 1, fragmentStart === -1 ? undefined : fragmentStart);
  const fragment = fragmentStart === -1 ? "" : url.slice(fragmentStart);
  const scrubbed = query
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      if (equals === -1) return pair;
      return isSensitiveQueryParam(pair.slice(0, equals)) ? `${pair.slice(0, equals)}=${LOG_REDACT_CENSOR}` : pair;
    })
    .join("&");
  return `${url.slice(0, queryStart)}?${scrubbed}${fragment}`;
}

/**
 * The pino-http `req` serializer. pino-http hands a custom serializer the
 * already-standard-serialized request (a fresh object: id, method, url,
 * query, params, headers, …), so this only rewrites the two places a query
 * value appears: the `url` string and Express' parsed `query` object
 * (copied, never mutated — it is the live request's own object).
 */
export function serializeRequestForLog<T extends { url?: unknown; query?: unknown }>(req: T): T {
  if (typeof req.url === "string") req.url = scrubUrlSecrets(req.url);
  if (req.query && typeof req.query === "object" && !Array.isArray(req.query)) {
    const query: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(req.query as Record<string, unknown>)) {
      query[name] = SENSITIVE_QUERY_PARAMS.has(name.toLowerCase()) ? LOG_REDACT_CENSOR : value;
    }
    req.query = query;
  }
  return req;
}
