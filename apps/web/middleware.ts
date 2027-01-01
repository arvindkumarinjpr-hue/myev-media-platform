import { NextResponse, type NextRequest } from "next/server";
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS,
  authCookieOptions,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS,
  REQUEST_PATH_HEADER,
  ROTATION_RETRY_DELAY_MS,
  SESSION_ENDED_REASON,
  SESSION_RETRY_COOKIE,
  SESSION_RETRY_COOKIE_MAX_AGE_SECONDS,
} from "./lib/auth-cookies";
import { safeNextPath } from "./lib/safe-redirect";
import { refreshSession, type RefreshedSession } from "./lib/session-refresh";

function setSessionCookies(response: NextResponse, session: RefreshedSession): void {
  response.cookies.set(ACCESS_TOKEN_COOKIE, session.accessToken, authCookieOptions(ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS));
  if (session.refreshTokenValue) {
    response.cookies.set(REFRESH_TOKEN_COOKIE, session.refreshTokenValue, authCookieOptions(REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS));
  }
}

function clearSessionCookies(response: NextResponse): void {
  response.cookies.delete(ACCESS_TOKEN_COOKIE);
  response.cookies.delete(REFRESH_TOKEN_COOKIE);
}

/** Marks that one automatic recovery has been tried — see SESSION_RETRY_COOKIE. */
function markRetried(response: NextResponse): void {
  response.cookies.set(SESSION_RETRY_COOKIE, "1", authCookieOptions(SESSION_RETRY_COOKIE_MAX_AGE_SECONDS));
}

/**
 * "Ask again in a moment": the same URL, once. The pause gives the
 * request that won the rotation time to deliver its new cookies to the
 * browser, so the repeat arrives carrying them.
 */
async function retrySameUrl(request: NextRequest): Promise<NextResponse> {
  await new Promise((resolve) => setTimeout(resolve, ROTATION_RETRY_DELAY_MS));
  const response = NextResponse.redirect(request.nextUrl);
  markRetried(response);
  return response;
}

/** Lets a signed-in page render, telling it its own URL (REQUEST_PATH_HEADER) and, after a refresh, the new token. */
function renderPage(request: NextRequest, session?: RefreshedSession): NextResponse {
  const headers = new Headers(request.headers);
  headers.set(REQUEST_PATH_HEADER, `${request.nextUrl.pathname}${request.nextUrl.search}`);
  if (session) {
    request.cookies.set(ACCESS_TOKEN_COOKIE, session.accessToken);
    if (session.refreshTokenValue) request.cookies.set(REFRESH_TOKEN_COOKIE, session.refreshTokenValue);
    headers.set("cookie", request.cookies.toString());
  }
  const response = NextResponse.next({ request: { headers } });
  if (session) setSessionCookies(response, session);
  return response;
}

/**
 * Gate for the signed-in area, and the one place a dead session is
 * cleaned up for page navigations.
 *
 * Audit remediation (earlier): the access cookie lives exactly as long as
 * the 15-minute access token, so after 15 idle minutes the browser simply
 * stops sending it. A missing access cookie with a refresh cookie present
 * tries one silent refresh first, and hands the new token to this same
 * request so Server Components render signed-in immediately.
 *
 * Audit remediation (this change):
 *
 * - The presence of the access cookie says nothing about whether the
 *   backend still accepts it (a session can be revoked at any moment).
 *   /login used to redirect to /workspaces whenever the cookie existed,
 *   and the pages there sent a refused session back to /login: a bounce
 *   that lasted until the cookie expired. A page or script that has been
 *   refused now comes to /login?reason=session, which never redirects on
 *   the strength of a cookie alone: it tries one refresh, and if the
 *   backend refuses that too, clears both cookies and shows the form.
 * - `next` keeps the query string. An OAuth return such as
 *   ".../accounts/connect/meta?discoveryToken=..." lost its token here
 *   whenever it passed through /login.
 * - A refresh that loses a race (`rotating`) is not a signed-out user:
 *   the winner is already handing the browser new cookies. The same URL
 *   is requested once more instead of going to /login.
 *
 * No redirect loop: every automatic "try again" redirect sets the
 * short-lived retry cookie and none is issued while it is present, and
 * /login?reason=session redirects onward only after the backend has
 * issued new tokens.
 */
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const hasAccessToken = Boolean(request.cookies.get(ACCESS_TOKEN_COOKIE)?.value);
  const refreshToken = request.cookies.get(REFRESH_TOKEN_COOKIE)?.value;
  const alreadyRetried = Boolean(request.cookies.get(SESSION_RETRY_COOKIE)?.value);
  const { pathname, search, searchParams } = request.nextUrl;

  if (pathname.startsWith("/workspaces")) {
    if (hasAccessToken) return renderPage(request);

    const outcome = await refreshSession(refreshToken, request.headers);
    if (outcome.status === "refreshed") return renderPage(request, outcome);
    if (outcome.status === "rotating" && !alreadyRetried) return retrySameUrl(request);

    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", `${pathname}${search}`);
    const response = NextResponse.redirect(loginUrl);
    // A refused refresh token is of no further use; drop it so nothing
    // presents it again. (Not on `unavailable`/`rotating`: the session
    // may well be alive.)
    if (outcome.status === "rejected") clearSessionCookies(response);
    return response;
  }

  if (pathname === "/login") {
    const next = safeNextPath(searchParams.get("next"));

    if (searchParams.get("reason") === SESSION_ENDED_REASON) {
      const outcome = await refreshSession(refreshToken, request.headers);
      if (outcome.status === "refreshed") {
        // Only the access token was stale. Back to where the user was —
        // marked, so that if that page is refused again it shows an error
        // instead of coming straight back here.
        const response = NextResponse.redirect(new URL(next, request.url));
        setSessionCookies(response, outcome);
        markRetried(response);
        return response;
      }
      if (outcome.status === "rotating" && !alreadyRetried) return retrySameUrl(request);
      const response = NextResponse.next();
      // The backend has refused the session outright: this is what ends
      // it in the browser. If the backend could not be asked, the cookies
      // stay (they may be fine) and the form is shown regardless.
      if (outcome.status === "rejected") clearSessionCookies(response);
      return response;
    }

    if (hasAccessToken) return NextResponse.redirect(new URL(next, request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/workspaces/:path*", "/login"],
};
