import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { ACCESS_TOKEN_COOKIE, REQUEST_PATH_HEADER, SESSION_RETRY_COOKIE, sessionEndedLoginPath } from "./auth-cookies";
import { BACKEND_READ_TIMEOUT_MS, backendFailure, backendFetch } from "./backend-fetch";
import { ApiError } from "./errors";
import { areSafePathSegments } from "./path-segments";
import { safeNextPath } from "./safe-redirect";

/**
 * The backend refused this page's access token.
 *
 * Audit remediation: this used to throw, which rendered an error page
 * whose "Sign in again" link went to /login — and middleware sent /login
 * straight back here because the (dead) access cookie was still present.
 * A Server Component cannot clear cookies, so the browser is sent to the
 * one place that can: /login?reason=session, where middleware tries a
 * last refresh and otherwise clears both cookies before the form renders.
 *
 * If one automatic recovery has just been tried (the retry cookie is
 * present) and the backend still says 401, redirecting again could only
 * go round in a circle, so the error is thrown to the error boundary
 * instead and the user decides what to do next.
 */
async function sessionEnded(payload: { code?: string; message?: string }): Promise<never> {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  if (cookieStore.get(SESSION_RETRY_COOKIE)?.value) {
    throw new ApiError(401, { code: payload.code ?? "AUTH_TOKEN_INVALID", message: payload.message ?? "Your session has expired. Please sign in again." });
  }
  redirect(sessionEndedLoginPath(safeNextPath(headerStore.get(REQUEST_PATH_HEADER), "")));
}

/**
 * Server Components read the httpOnly cookie and call the backend directly — no self-referential round-trip through /api/backend, which exists only for the browser. No refresh-on-401 here: a Server Component render cannot set cookies, so a refused token is handed to middleware via /login?reason=session (see sessionEnded above).
 *
 * The backend path is given as separate segments, never as one string.
 * Audit remediation: callers used to interpolate route params into a path
 * string, and Next.js hands params over already percent-decoded —
 * "/workspaces/x%2F..%2F..%2Fhealth" arrives as the workspace id
 * "x/../../health", which sent the user's bearer token to a different
 * backend path. One argument is now exactly one path segment: each must
 * pass the same allow-list as the browser proxy (so a "/" inside a param
 * cannot add segments either), and a path that does not is simply a page
 * that does not exist.
 */
export async function serverGet<T>(...segments: string[]): Promise<T> {
  if (!areSafePathSegments(segments)) notFound();

  const cookieStore = await cookies();
  const accessToken = cookieStore.get(ACCESS_TOKEN_COOKIE)?.value;
  if (!accessToken) return sessionEnded({ code: "AUTH_TOKEN_INVALID", message: "Not signed in." });

  const workspaceId = segments[0] === "workspaces" ? segments[1] : undefined;
  let res: Response;
  try {
    res = await backendFetch(
      segments.map(encodeURIComponent).join("/"),
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
        },
      },
      BACKEND_READ_TIMEOUT_MS,
    );
  } catch (error) {
    // A stalled or unreachable backend becomes an error the boundary can
    // show (with its Retry button) instead of a render that never ends.
    const failure = backendFailure(error);
    throw new ApiError(failure.status, failure.body);
  }
  const payload = await res.json().catch(() => ({}));
  if (res.status === 401) return sessionEnded(payload);
  if (!res.ok) {
    throw new ApiError(res.status, payload);
  }
  return payload.data as T;
}

export async function isAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  return Boolean(cookieStore.get(ACCESS_TOKEN_COOKIE)?.value);
}
