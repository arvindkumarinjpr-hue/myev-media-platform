import { BACKEND_AUTH_TIMEOUT_MS, backendFetch } from "./backend-fetch";
import { REFRESH_TOKEN_COOKIE } from "./auth-cookies";
import { clientContextHeaders } from "./client-ip";

export interface RefreshedSession {
  accessToken: string;
  /** The rotated refresh token to store, or null when the backend sent none. */
  refreshTokenValue: string | null;
}

/**
 * What a refresh attempt established. Callers must tell these apart —
 * they used to be one `null`, and the session was ended for all of them:
 *
 * - `refreshed`    new tokens; store them.
 * - `rotating`     the backend says another request is rotating this very
 *                  token right now. The session is fine and the browser is
 *                  about to receive (or already has) new cookies from that
 *                  other request: try again, do not sign the user out.
 * - `rejected`     the backend refused the token, or there was none. The
 *                  session is over; clear the cookies.
 * - `unavailable`  the backend could not be asked (down, timed out, 5xx).
 *                  Nothing is known about the session; leave the cookies.
 */
export type RefreshOutcome =
  | ({ status: "refreshed" } & RefreshedSession)
  | { status: "rotating" }
  | { status: "rejected" }
  | { status: "unavailable" };

/**
 * Audit remediation — one refresh per refresh token, shared by everyone
 * who asks in the same place.
 *
 * A page fires several API calls at once. When the 15-minute access token
 * had expired, each of them independently called /auth/refresh with the
 * SAME refresh token. The backend rotates on first use, so the others
 * presented an already-rotated token: at best a wasted round trip, at
 * worst (outside the backend's short concurrency grace) refresh-token
 * reuse detection, which revokes the whole session family and logs the
 * user out mid-work.
 *
 * Concurrent callers now await one in-flight refresh, and its result is
 * kept for a few seconds so a request that arrives just after — still
 * carrying the old cookie — reuses the new tokens instead of replaying
 * the rotated one.
 *
 * This does NOT cover every caller. The map lives in one JavaScript
 * bundle: middleware (edge bundle) and the proxy route handler each have
 * their own copy, as does every server process. So a page navigation and
 * an API call, or two instances, can still present the same token at the
 * same moment. The backend then answers the loser with
 * AUTH_TOKEN_ROTATION_IN_PROGRESS, which is reported here as `rotating`
 * and handled by each caller as "retry", never as "signed out".
 */
const RESULT_TTL_MS = 10_000;
const MAX_ENTRIES = 5_000;
const inFlightOrRecent = new Map<string, { promise: Promise<RefreshOutcome>; expiresAt: number }>();

function evictExpired(now: number): void {
  for (const [key, entry] of inFlightOrRecent) if (entry.expiresAt <= now) inFlightOrRecent.delete(key);
}

/**
 * `requestHeaders` are the browser request's own headers: its User-Agent
 * and (behind a trusted proxy) address are passed on so the backend's
 * session and audit records describe the user, not this server.
 */
export function refreshSession(refreshTokenValue: string | undefined, requestHeaders?: Headers): Promise<RefreshOutcome> {
  if (!refreshTokenValue) return Promise.resolve({ status: "rejected" });
  const now = Date.now();
  // Entries are dropped by age on every call, not only once the map is
  // full: the keys are live refresh tokens and the values hold fresh
  // ones, and neither should sit in memory after its few seconds of use.
  evictExpired(now);
  const existing = inFlightOrRecent.get(refreshTokenValue);
  if (existing) return existing.promise;
  if (inFlightOrRecent.size >= MAX_ENTRIES) inFlightOrRecent.clear();

  const promise = callRefresh(refreshTokenValue, requestHeaders).catch((): RefreshOutcome => ({ status: "unavailable" }));
  inFlightOrRecent.set(refreshTokenValue, { promise, expiresAt: now + RESULT_TTL_MS });
  // Only a success is worth remembering: let the next caller retry anything else.
  void promise.then((result) => {
    if (result.status !== "refreshed" && inFlightOrRecent.get(refreshTokenValue)?.promise === promise) inFlightOrRecent.delete(refreshTokenValue);
  });
  // The sweep above only runs when another refresh happens; on a quiet
  // server that could be a long time. Drop this entry when it expires.
  const timer = setTimeout(() => {
    if (inFlightOrRecent.get(refreshTokenValue)?.promise === promise) inFlightOrRecent.delete(refreshTokenValue);
  }, RESULT_TTL_MS);
  (timer as { unref?: () => void }).unref?.();
  return promise;
}

async function callRefresh(refreshTokenValue: string, requestHeaders?: Headers): Promise<RefreshOutcome> {
  const res = await backendFetch(
    "auth/refresh",
    {
      method: "POST",
      headers: { ...(requestHeaders ? clientContextHeaders(requestHeaders) : {}), Cookie: `${REFRESH_TOKEN_COOKIE}=${refreshTokenValue}` },
    },
    BACKEND_AUTH_TIMEOUT_MS,
  );
  const payload = await res.json().catch(() => null);
  if (res.status === 401 && payload?.code === "AUTH_TOKEN_ROTATION_IN_PROGRESS") return { status: "rotating" };
  // A client error is the backend's verdict on this token. Rate limiting
  // (429), a server error or a malformed success says nothing about
  // whether the token is still good.
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return { status: "rejected" };
  if (!res.ok || !payload?.data?.access_token) return { status: "unavailable" };

  const setCookieValues = res.headers.getSetCookie?.() ?? [];
  const nextRefreshCookie = setCookieValues.find((value) => value.startsWith(`${REFRESH_TOKEN_COOKIE}=`));
  const match = nextRefreshCookie?.match(new RegExp(`${REFRESH_TOKEN_COOKIE}=([^;]+)`));
  return { status: "refreshed", accessToken: payload.data.access_token as string, refreshTokenValue: match ? match[1] : null };
}

/** Test-only: forget every remembered refresh. */
export function resetSessionRefreshCacheForTests(): void {
  inFlightOrRecent.clear();
}

/** Test-only: how many refreshes are currently remembered. */
export function sessionRefreshCacheSizeForTests(): number {
  return inFlightOrRecent.size;
}
