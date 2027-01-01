import { backendUrl } from "./config";
import { REFRESH_TOKEN_COOKIE } from "./auth-cookies";

export interface RefreshedSession {
  accessToken: string;
  /** The rotated refresh token to store, or null when the backend sent none. */
  refreshTokenValue: string | null;
}

/**
 * Audit remediation — one refresh per refresh token, shared by everyone
 * who asks.
 *
 * A page fires several API calls at once. When the 15-minute access token
 * had expired, each of them independently called /auth/refresh with the
 * SAME refresh token. The backend rotates on first use, so the others
 * presented an already-rotated token: at best a wasted round trip, at
 * worst (outside the backend's short concurrency grace) refresh-token
 * reuse detection, which revokes the whole session family and logs the
 * user out mid-work.
 *
 * All concurrent callers now await one in-flight refresh, and its result
 * is kept for a few seconds so a request that arrives just after —
 * still carrying the old cookie — reuses the new tokens instead of
 * replaying the rotated one. Per server process, which is how this app is
 * deployed; a multi-instance deployment additionally relies on the
 * backend's own concurrent-rotation grace.
 */
const RESULT_TTL_MS = 10_000;
const MAX_ENTRIES = 5_000;
const inFlightOrRecent = new Map<string, { promise: Promise<RefreshedSession | null>; expiresAt: number }>();

export function refreshSession(refreshTokenValue: string | undefined): Promise<RefreshedSession | null> {
  if (!refreshTokenValue) return Promise.resolve(null);
  const now = Date.now();
  const existing = inFlightOrRecent.get(refreshTokenValue);
  if (existing && existing.expiresAt > now) return existing.promise;

  if (inFlightOrRecent.size >= MAX_ENTRIES) {
    for (const [key, entry] of inFlightOrRecent) if (entry.expiresAt <= now) inFlightOrRecent.delete(key);
    if (inFlightOrRecent.size >= MAX_ENTRIES) inFlightOrRecent.clear();
  }

  const promise = callRefresh(refreshTokenValue).catch(() => null);
  inFlightOrRecent.set(refreshTokenValue, { promise, expiresAt: now + RESULT_TTL_MS });
  // A failed refresh is not worth remembering: let the next caller retry.
  void promise.then((result) => {
    if (!result && inFlightOrRecent.get(refreshTokenValue)?.promise === promise) inFlightOrRecent.delete(refreshTokenValue);
  });
  return promise;
}

async function callRefresh(refreshTokenValue: string): Promise<RefreshedSession | null> {
  const res = await fetch(`${backendUrl()}/api/v1/auth/refresh`, {
    method: "POST",
    headers: { Cookie: `${REFRESH_TOKEN_COOKIE}=${refreshTokenValue}` },
    cache: "no-store",
  });
  if (!res.ok) return null;
  const payload = await res.json().catch(() => null);
  if (!payload?.data?.access_token) return null;

  const setCookieValues = res.headers.getSetCookie?.() ?? [];
  const nextRefreshCookie = setCookieValues.find((value) => value.startsWith(`${REFRESH_TOKEN_COOKIE}=`));
  const match = nextRefreshCookie?.match(new RegExp(`${REFRESH_TOKEN_COOKIE}=([^;]+)`));
  return { accessToken: payload.data.access_token as string, refreshTokenValue: match ? match[1] : null };
}

/** Test-only: forget every remembered refresh. */
export function resetSessionRefreshCacheForTests(): void {
  inFlightOrRecent.clear();
}
