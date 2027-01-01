// Module 2 Phase 2.6 — the access token never reaches browser JS. It's set
// here as its own httpOnly cookie (on this app's own origin) by
// app/api/auth/login, read back only by server-side code (the backend
// proxy route, middleware), and forwarded as `Authorization: Bearer` when
// calling the real backend. The backend's own refresh_token cookie is
// relayed through unchanged — this app never reads or sets its value
// itself, only passes it along on refresh.
export const ACCESS_TOKEN_COOKIE = "myev_access_token";
export const REFRESH_TOKEN_COOKIE = "refresh_token";

// Matches ACCESS_TOKEN_TTL_SECONDS's backend default (900s / 15min) — see
// apps/api/src/config/configuration.ts. Kept as a constant here rather
// than plumbed through an extra request round-trip; if the backend's TTL
// ever changes, the proxy's refresh-on-401 path (not this cookie's own
// maxAge) is what actually keeps the session alive past it.
export const ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS = 900;
// Matches the backend's own refresh token TTL default (30 days) — see
// REFRESH_TOKEN_TTL_SECONDS in apps/api/src/config/configuration.ts.
export const REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

/**
 * `lax`, not `strict`.
 *
 * These were `strict` on the reasoning that every request to this app is
 * same-origin. That is not true of one flow: connecting a publishing
 * channel sends the browser to Google or Meta and back, and the return is
 * a top-level navigation that started on their site. A `strict` cookie is
 * withheld from it, so the user landed back here looking signed out and
 * was sent to /login in the middle of connecting an account.
 *
 * `lax` sends the cookies on a top-level GET navigation from another site
 * and on nothing else cross-site: no cross-site POST, no fetch, no iframe,
 * no image. That is looser than `strict`, and what it gives up is covered
 * explicitly instead: no GET in this app changes state, and every request
 * that does must pass lib/request-guard.ts (same-origin Origin/Referer and
 * a JSON content type). The backend's own refresh_token cookie attributes
 * are irrelevant here: the browser only ever holds the copies this app
 * sets.
 *
 * Shared by every place that sets these cookies (login, the proxy's
 * refresh path, middleware) so they can never silently drift apart.
 */
export function authCookieOptions(maxAgeSeconds: number): { httpOnly: true; secure: boolean; sameSite: "lax"; path: "/"; maxAge: number } {
  return { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: maxAgeSeconds };
}

/**
 * Marks "one automatic session recovery has just been tried". Set for a
 * few seconds alongside any redirect that is meant to fix a session
 * problem by itself (see middleware.ts); while it is present no second
 * automatic redirect is issued, so a problem that a retry does not fix
 * ends on a page the user can act on instead of in a redirect loop.
 */
export const SESSION_RETRY_COOKIE = "myev_session_retry";
export const SESSION_RETRY_COOKIE_MAX_AGE_SECONDS = 15;

/**
 * Where a page or script sends the browser once the backend has refused
 * the session. Middleware recognises `reason=session` on /login: it makes
 * one last attempt to renew the session and otherwise clears both cookies
 * before the form renders (a Server Component cannot clear cookies
 * itself). `next` is where to return after signing in.
 */
export const SESSION_ENDED_REASON = "session";

export function sessionEndedLoginPath(next?: string | null): string {
  const params = new URLSearchParams({ reason: SESSION_ENDED_REASON });
  if (next) params.set("next", next);
  return `/login?${params.toString()}`;
}

/**
 * Request header middleware sets on every signed-in page request: the
 * path and query being rendered. A Server Component has no other way to
 * learn its own URL, and needs it to send the user back after signing in
 * again. Middleware always overwrites it, so a value supplied by the
 * client never reaches a page.
 */
export const REQUEST_PATH_HEADER = "x-myev-request-path";

/**
 * How long a caller that was told `rotating` should wait before trying
 * again. The winning request still has to finish and deliver its
 * Set-Cookie to the browser; retrying at once would only present the old
 * token a second time. Comfortably inside the backend's 10s grace window,
 * after which a replayed token counts as theft and revokes the session.
 */
export const ROTATION_RETRY_DELAY_MS = 400;
