import { ROTATION_RETRY_DELAY_MS, sessionEndedLoginPath } from "./auth-cookies";
import { ApiError, type ApiErrorBody } from "./errors";

/** The proxy's "your session is being renewed by another request" 401 — see app/api/backend/[...path]/route.ts. */
const REFRESH_IN_PROGRESS = "AUTH_REFRESH_IN_PROGRESS";

async function send(path: string, init?: RequestInit): Promise<{ res: Response; payload: unknown }> {
  const res = await fetch(`/api/backend/${path}`, {
    ...init,
    headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers },
  });
  return { res, payload: await res.json().catch(() => ({})) };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let { res, payload } = await send(path, init);

  // Audit remediation: a page navigation (middleware) and this call can
  // both try to renew the session with the same refresh token. The loser
  // used to be told plain 401 and the user was thrown to /login, although
  // the winner had already put fresh cookies in this browser. The proxy
  // now names that case; wait a moment for those cookies to land and send
  // the request once more. Safe for writes too: a 401 means the backend
  // never ran the first attempt.
  if (res.status === 401 && (payload as Partial<ApiErrorBody>).code === REFRESH_IN_PROGRESS) {
    await new Promise((resolve) => setTimeout(resolve, ROTATION_RETRY_DELAY_MS));
    ({ res, payload } = await send(path, init));
  }

  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined") {
      // The proxy's own refresh-on-401 retry already failed by the time a
      // Client Component sees this — the session is genuinely over, and
      // the proxy has cleared its cookies. Every caller would otherwise
      // need to remember to check for this themselves; handling it once
      // here means none of them do. `reason=session` makes middleware
      // finish the job for any cookie that is somehow still there, so
      // /login can never bounce back; `next` returns the user to this
      // page after signing in.
      window.location.href = sessionEndedLoginPath(`${window.location.pathname}${window.location.search}`);
    }
    throw new ApiError(res.status, payload as ApiErrorBody);
  }
  return (payload as { data: T }).data;
}

export const apiClient = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) => request<T>(path, { method: "POST", body: body !== undefined ? JSON.stringify(body) : undefined }),
  put: <T>(path: string, body: unknown) => request<T>(path, { method: "PUT", body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) => request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};
