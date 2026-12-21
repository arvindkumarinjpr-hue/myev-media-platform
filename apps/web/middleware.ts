import { NextResponse, type NextRequest } from "next/server";
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS,
  authCookieOptions,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS,
} from "./lib/auth-cookies";
import { refreshSession } from "./lib/session-refresh";

/**
 * Gate for the signed-in area.
 *
 * Audit remediation: the access cookie lives exactly as long as the
 * 15-minute access token, so after 15 idle minutes the browser simply
 * stops sending it. This used to read that as "signed out" and bounce a
 * user with a perfectly good refresh token to /login on their next page
 * navigation (API calls through the proxy refreshed fine; page loads did
 * not). A missing access cookie with a refresh cookie present now tries
 * one silent refresh first, and hands the new token to this same request
 * so Server Components render signed-in immediately.
 */
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const hasAccessToken = Boolean(request.cookies.get(ACCESS_TOKEN_COOKIE)?.value);
  const refreshToken = request.cookies.get(REFRESH_TOKEN_COOKIE)?.value;
  const { pathname } = request.nextUrl;

  if (pathname.startsWith("/workspaces") && !hasAccessToken) {
    const refreshed = await refreshSession(refreshToken).catch(() => null);
    if (refreshed) {
      request.cookies.set(ACCESS_TOKEN_COOKIE, refreshed.accessToken);
      if (refreshed.refreshTokenValue) request.cookies.set(REFRESH_TOKEN_COOKIE, refreshed.refreshTokenValue);
      const headers = new Headers(request.headers);
      headers.set("cookie", request.cookies.toString());
      const response = NextResponse.next({ request: { headers } });
      response.cookies.set(ACCESS_TOKEN_COOKIE, refreshed.accessToken, authCookieOptions(ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS));
      if (refreshed.refreshTokenValue) {
        response.cookies.set(REFRESH_TOKEN_COOKIE, refreshed.refreshTokenValue, authCookieOptions(REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS));
      }
      return response;
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }
  if (pathname === "/login" && hasAccessToken) {
    return NextResponse.redirect(new URL("/workspaces", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/workspaces/:path*", "/login"],
};
