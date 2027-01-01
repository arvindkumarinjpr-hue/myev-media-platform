import { NextResponse } from "next/server";

/**
 * Largest request body this app accepts. Everything the browser sends is
 * JSON; the biggest legitimate one is an article body (up to 200,000
 * characters, so at most ~800 KB even if every character needed four
 * bytes, and far less in practice). File uploads never pass through here
 * — they go straight to object storage with a presigned URL.
 */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

type Rejection = { ok: false; response: NextResponse };
type Accepted = { ok: true; body: string | undefined };

function reject(status: number, code: string, message: string): Rejection {
  return { ok: false, response: NextResponse.json({ code, message }, { status }) };
}

function firstValue(header: string | null): string | null {
  const value = header?.split(",")[0]?.trim();
  return value ? value : null;
}

function parseOrigin(value: string | null): URL | null {
  if (!value || value === "null") return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * True when the request was sent by a page of this app.
 *
 * The request names its source in Origin (every browser sends it on
 * POST/PUT/PATCH/DELETE), or failing that in Referer. That source must be
 * this app: the host the browser addressed, which is the Host header, or
 * X-Forwarded-Host when a reverse proxy sits in front and rewrites Host.
 * Neither can be chosen by another site's page — a cross-site form cannot
 * set request headers at all, and a cross-site fetch that tries triggers
 * a CORS preflight this app never answers — so honouring them does not
 * widen what is accepted.
 *
 * The scheme is compared only when the proxy states it (X-Forwarded-
 * Proto). Behind TLS termination this server sees plain http, and
 * guessing would reject every legitimate request.
 *
 * WEB_PUBLIC_ORIGIN (comma-separated origins, e.g. "https://app.example")
 * is for a proxy that forwards neither the original Host nor
 * X-Forwarded-Host; a listed origin is accepted as-is.
 *
 * A request with neither Origin nor Referer is refused: no browser sends
 * a state-changing request like that, and anything that does is not a
 * signed-in user's page.
 */
export function isSameOriginRequest(request: Request): boolean {
  const source = parseOrigin(request.headers.get("origin")) ?? parseOrigin(request.headers.get("referer"));
  if (!source) return false;

  const configured = (process.env.WEB_PUBLIC_ORIGIN ?? "")
    .split(",")
    .map((value) => parseOrigin(value.trim())?.origin)
    .filter((value): value is string => Boolean(value));
  if (configured.includes(source.origin)) return true;

  const forwardedProto = firstValue(request.headers.get("x-forwarded-proto"));
  if (forwardedProto && source.protocol !== `${forwardedProto.toLowerCase()}:`) return false;

  const ownHosts = [firstValue(request.headers.get("x-forwarded-host")), firstValue(request.headers.get("host"))];
  try {
    ownHosts.push(new URL(request.url).host);
  } catch {
    // An unparsable request URL simply contributes no candidate.
  }
  return ownHosts.some((host) => host !== null && host.toLowerCase() === source.host.toLowerCase());
}

function isJsonContentType(request: Request): boolean {
  const mediaType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

async function readLimited(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Audit remediation — the one gate every state-changing request passes
 * (the backend proxy for anything but GET/HEAD, and each auth route).
 *
 * 1. Cross-site request forgery. The session lives in cookies, which the
 *    browser attaches on its own. These routes used to read the body as
 *    text whatever its Content-Type, so a plain HTML form on another site
 *    (text/plain, no preflight) could post a body that parsed as JSON.
 *    SameSite cookies were the only thing in the way, and they are Lax
 *    now (see lib/auth-cookies.ts). So: the request must come from this
 *    app's own origin, and a body must be declared as application/json —
 *    a content type no cross-site form can send and no cross-site script
 *    can send without a preflight.
 * 2. Unbounded bodies. The whole body was buffered before any check. It
 *    is now refused on a too-large Content-Length before a byte is read,
 *    and the read itself stops at the limit (Content-Length can be absent
 *    or wrong).
 *
 * Returns the body text (undefined when there is none), so a caller never
 * needs to read the request itself.
 */
export async function guardStateChangingRequest(request: Request, maxBytes = MAX_JSON_BODY_BYTES): Promise<Accepted | Rejection> {
  if (!isSameOriginRequest(request)) {
    return reject(403, "CSRF_ORIGIN_MISMATCH", "This request did not come from the app. Reload the page and try again.");
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return reject(413, "REQUEST_TOO_LARGE", "That request is too large.");
  }
  const declaresBody = declaredLength > 0 || request.headers.has("transfer-encoding");
  if (declaresBody && !isJsonContentType(request)) {
    return reject(403, "CSRF_CONTENT_TYPE", "Requests must be sent as application/json.");
  }

  const text = await readLimited(request, maxBytes);
  if (text === null) return reject(413, "REQUEST_TOO_LARGE", "That request is too large.");
  if (text.length === 0) return { ok: true, body: undefined };
  if (!isJsonContentType(request)) {
    return reject(403, "CSRF_CONTENT_TYPE", "Requests must be sent as application/json.");
  }
  return { ok: true, body: text };
}

/** Parses a guarded body as a JSON object; null for anything else. */
export function parseJsonObject(body: string | undefined): Record<string, unknown> | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
