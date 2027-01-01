import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS,
  authCookieOptions,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS,
} from "../../../../lib/auth-cookies";
import { BACKEND_READ_TIMEOUT_MS, BACKEND_WRITE_TIMEOUT_MS, backendFailure, backendFetch } from "../../../../lib/backend-fetch";
import { clientIpHeaders } from "../../../../lib/client-ip";
import { areSafePathSegments } from "../../../../lib/path-segments";
import { guardStateChangingRequest } from "../../../../lib/request-guard";
import { refreshSession } from "../../../../lib/session-refresh";

function relay(backendRes: Response, payload: string): NextResponse {
  return new NextResponse(payload, { status: backendRes.status, headers: { "Content-Type": "application/json" } });
}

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
  // Every segment here becomes a literal path component forwarded
  // verbatim to the backend — reject anything that isn't one (see
  // lib/path-segments.ts; the same rule guards lib/server-api.ts).
  if (!areSafePathSegments(path)) {
    return NextResponse.json({ code: "INVALID_PROXY_PATH", message: "Invalid request path." }, { status: 400 });
  }

  const method = request.method;
  const isRead = method === "GET" || method === "HEAD";
  let body: string | undefined;
  if (!isRead) {
    // Same-origin, JSON-only and size-capped before anything is buffered
    // or any cookie is used — see lib/request-guard.ts.
    const guarded = await guardStateChangingRequest(request);
    if (!guarded.ok) return guarded.response;
    body = method === "DELETE" ? undefined : guarded.body;
  }

  const cookieStore = await cookies();
  const accessToken = cookieStore.get(ACCESS_TOKEN_COOKIE)?.value;
  const targetPath = path.map(encodeURIComponent).join("/");
  const search = request.nextUrl.search;
  const workspaceId = path[0] === "workspaces" ? path[1] : undefined;

  const doFetch = (token: string) =>
    backendFetch(
      `${targetPath}${search}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...clientIpHeaders(request.headers),
        },
        body,
      },
      isRead ? BACKEND_READ_TIMEOUT_MS : BACKEND_WRITE_TIMEOUT_MS,
    );

  try {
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
    const backendRes = accessToken ? await doFetch(accessToken) : null;
    if (backendRes && backendRes.status !== 401) return relay(backendRes, await backendRes.text());

    const refreshed = await refreshSession(cookieStore.get(REFRESH_TOKEN_COOKIE)?.value, request.headers);

    if (refreshed.status === "refreshed") {
      const retried = await doFetch(refreshed.accessToken);
      const response = relay(retried, await retried.text());
      response.cookies.set(ACCESS_TOKEN_COOKIE, refreshed.accessToken, authCookieOptions(ACCESS_TOKEN_COOKIE_MAX_AGE_SECONDS));
      if (refreshed.refreshTokenValue) {
        response.cookies.set(REFRESH_TOKEN_COOKIE, refreshed.refreshTokenValue, authCookieOptions(REFRESH_TOKEN_COOKIE_MAX_AGE_SECONDS));
      }
      return response;
    }

    if (refreshed.status === "rotating") {
      // Another request (a page navigation through middleware, or another
      // server instance) is rotating this same refresh token right now
      // and will hand the browser new cookies. The session is alive: say
      // so with a code of its own so the client retries (lib/api-client.ts)
      // instead of treating this 401 as signed out. Cookies untouched.
      return NextResponse.json(
        { code: "AUTH_REFRESH_IN_PROGRESS", message: "Your session is being renewed. Please try again." },
        { status: 401 },
      );
    }

    if (refreshed.status === "unavailable") {
      // The backend could not be asked, so nothing is known about the
      // session: report the outage and leave the cookies alone.
      return NextResponse.json(
        { code: "BACKEND_UNAVAILABLE", message: "The server could not be reached. Please try again." },
        { status: 502 },
      );
    }

    // Audit remediation: the backend has refused both the access token
    // and the refresh token — the session is over (signed out elsewhere,
    // revoked, or expired). The cookies used to be left in place, and
    // since middleware treats the mere presence of the access cookie as
    // "signed in" it sent /login straight back to /workspaces: the user
    // bounced between the two until the cookie expired, up to 15 minutes.
    // Clearing both here lets that 401 end on the sign-in form.
    const response = backendRes
      ? relay(backendRes, await backendRes.text())
      : NextResponse.json({ code: "AUTH_TOKEN_INVALID", message: "Not signed in." }, { status: 401 });
    response.cookies.delete(ACCESS_TOKEN_COOKIE);
    response.cookies.delete(REFRESH_TOKEN_COOKIE);
    return response;
  } catch (error) {
    // A stalled or unreachable backend is a clean 504/502, not a hang or
    // an unhandled 500.
    const failure = backendFailure(error);
    return NextResponse.json(failure.body, { status: failure.status });
  }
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
