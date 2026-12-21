import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { backendUrl } from "../../../../lib/config";
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS,
  authCookieOptions,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS,
} from "../../../../lib/auth-cookies";
import { clientIpHeaders } from "../../../../lib/client-ip";
import { refreshSession } from "../../../../lib/session-refresh";

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * The one place the browser's own requests ever leave this app's origin.
 * Every Knowledge Pack / Project / Workspace call from a Client Component
 * goes through here: attaches the httpOnly access token as
 * `Authorization: Bearer`, forwards the `workspaces/:workspaceId/...`
 * segment as `X-Workspace-Id` too (WorkspaceContextGuard expects both),
 * and — since the access token is a short-lived 15-minute bearer token —
 * retries exactly once via the refresh_token cookie on a 401 before
 * giving up and reporting it to the client.
 */
async function handle(request: NextRequest, path: string[]): Promise<Response> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get(ACCESS_TOKEN_COOKIE)?.value;

  // Every segment here becomes a literal path component forwarded
  // verbatim to the backend — reject anything that isn't (`..` could
  // otherwise be used to walk the forwarded path outside `/api/v1/*`;
  // an empty segment can only arise from a malformed/double-slashed URL).
  // No legitimate backend route ever needs either.
  // Audit remediation: an allow-list, not just a "no `..`" check. A
  // decoded segment containing "/", "\\", "?", "#", "%", "." alone, or any
  // character outside the unreserved set could otherwise re-shape the
  // forwarded URL (e.g. an encoded slash walking it outside the intended
  // route). Every real backend route segment is a word or a UUID.
  if (path.length === 0 || path.some((segment) => !SAFE_PATH_SEGMENT.test(segment) || segment === "." || segment === "..")) {
    return NextResponse.json({ code: "INVALID_PROXY_PATH", message: "Invalid request path." }, { status: 400 });
  }

  const targetPath = path.map(encodeURIComponent).join("/");
  const search = request.nextUrl.search;
  const workspaceId = path[0] === "workspaces" ? path[1] : undefined;
  const method = request.method;
  const body = method === "GET" || method === "DELETE" ? undefined : await request.text();

  const doFetch = (token: string) =>
    fetch(`${backendUrl()}/api/v1/${targetPath}${search}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...clientIpHeaders(request.headers),
      },
      body,
    });

  // The access-token cookie's own Max-Age is set to match the backend
  // JWT's TTL exactly (both 900s) — so once it elapses, the BROWSER
  // itself stops sending the cookie at all; it isn't merely rejected by
  // the backend, it's simply absent here. That must still attempt a
  // refresh via the refresh_token cookie, exactly like a present-but-401
  // access token does below — otherwise an actively used session with a
  // perfectly valid, unexpired refresh_token gets thrown to /login every
  // ~15 minutes (regression: this early-returned 401 before ever
  // consulting refresh_token, silently defeating the refresh mechanism
  // this route otherwise fully implements).
  let backendRes = accessToken ? await doFetch(accessToken) : null;

  if (!backendRes || backendRes.status === 401) {
    const refreshed = await refreshSession(cookieStore.get(REFRESH_TOKEN_COOKIE)?.value);
    if (refreshed) {
      backendRes = await doFetch(refreshed.accessToken);
      const payload = await backendRes.text();
      const response = new NextResponse(payload, { status: backendRes.status, headers: { "Content-Type": "application/json" } });
      response.cookies.set(ACCESS_TOKEN_COOKIE, refreshed.accessToken, authCookieOptions(ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS));
      if (refreshed.refreshTokenValue) {
        response.cookies.set(REFRESH_TOKEN_COOKIE, refreshed.refreshTokenValue, authCookieOptions(REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS));
      }
      return response;
    }
    if (!backendRes) {
      return NextResponse.json({ code: "AUTH_TOKEN_INVALID", message: "Not signed in." }, { status: 401 });
    }
  }

  const payload = await backendRes.text();
  return new NextResponse(payload, { status: backendRes.status, headers: { "Content-Type": "application/json" } });
}

type RouteParams = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, { params }: RouteParams): Promise<Response> {
  return handle(request, (await params).path);
}
export async function POST(request: NextRequest, { params }: RouteParams): Promise<Response> {
  return handle(request, (await params).path);
}
// Audit remediation: PUT was never exported, so every PUT from the browser
// (e.g. rotating a WordPress channel credential) died here with a 405.
export async function PUT(request: NextRequest, { params }: RouteParams): Promise<Response> {
  return handle(request, (await params).path);
}
export async function PATCH(request: NextRequest, { params }: RouteParams): Promise<Response> {
  return handle(request, (await params).path);
}
export async function DELETE(request: NextRequest, { params }: RouteParams): Promise<Response> {
  return handle(request, (await params).path);
}
