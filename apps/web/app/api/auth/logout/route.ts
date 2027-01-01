import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from "../../../../lib/auth-cookies";
import { BACKEND_AUTH_TIMEOUT_MS, backendFetch } from "../../../../lib/backend-fetch";
import { clientContextHeaders } from "../../../../lib/client-ip";
import { guardStateChangingRequest } from "../../../../lib/request-guard";

export async function POST(request: Request): Promise<Response> {
  const guarded = await guardStateChangingRequest(request);
  if (!guarded.ok) return guarded.response;

  const cookieStore = await cookies();
  const accessToken = cookieStore.get(ACCESS_TOKEN_COOKIE)?.value;
  const refreshToken = cookieStore.get(REFRESH_TOKEN_COOKIE)?.value;

  // Audit remediation: the backend session is revoked even when the
  // 15-minute access cookie has already expired — the refresh cookie alone
  // identifies it. (It used to skip the backend entirely in that case,
  // leaving a live refresh token behind after "logout".)
  if (accessToken || refreshToken) {
    // Signing out of this browser must always work, so a backend failure
    // never fails the request: the cookies are cleared regardless. It is
    // no longer swallowed silently though — if the backend did not revoke
    // the session, the refresh token stays valid server-side until it
    // expires, and whoever runs this needs to be able to see that.
    try {
      const backendRes = await backendFetch(
        "auth/logout",
        {
          method: "POST",
          headers: {
            ...clientContextHeaders(request.headers),
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
            ...(refreshToken ? { Cookie: `${REFRESH_TOKEN_COOKIE}=${refreshToken}` } : {}),
          },
        },
        BACKEND_AUTH_TIMEOUT_MS,
      );
      if (!backendRes.ok) console.error(`[auth/logout] backend did not revoke the session (HTTP ${backendRes.status}); cookies cleared locally.`);
    } catch (error) {
      console.error(`[auth/logout] backend unreachable (${(error as Error)?.name ?? "error"}); cookies cleared locally.`);
    }
  }

  const response = NextResponse.json({ data: { success: true } });
  response.cookies.delete(ACCESS_TOKEN_COOKIE);
  response.cookies.delete(REFRESH_TOKEN_COOKIE);
  return response;
}
