import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { backendUrl } from "../../../../lib/config";
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from "../../../../lib/auth-cookies";

export async function POST(): Promise<Response> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get(ACCESS_TOKEN_COOKIE)?.value;
  const refreshToken = cookieStore.get(REFRESH_TOKEN_COOKIE)?.value;

  // Audit remediation: the backend session is revoked even when the
  // 15-minute access cookie has already expired — the refresh cookie alone
  // identifies it. (It used to skip the backend entirely in that case,
  // leaving a live refresh token behind after "logout".)
  if (accessToken || refreshToken) {
    await fetch(`${backendUrl()}/api/v1/auth/logout`, {
      method: "POST",
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(refreshToken ? { Cookie: `${REFRESH_TOKEN_COOKIE}=${refreshToken}` } : {}),
      },
    }).catch(() => undefined);
  }

  const response = NextResponse.json({ data: { success: true } });
  response.cookies.delete(ACCESS_TOKEN_COOKIE);
  response.cookies.delete(REFRESH_TOKEN_COOKIE);
  return response;
}
