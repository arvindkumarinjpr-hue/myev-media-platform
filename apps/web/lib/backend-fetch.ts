import { backendUrl } from "./config";

/**
 * Audit remediation — no backend call is allowed to hang.
 *
 * None of the server-side fetches had a timeout, so a stalled API left
 * the browser request (and the Node worker serving it) waiting until the
 * reverse proxy gave up. Every call now carries a deadline and a stall
 * becomes an ordinary, reportable failure.
 *
 * Reads get 30s. Writes get 60s: AI work is queued and returns at once,
 * but a few writes do real work in the request (media finalisation,
 * channel connection checks) and timing one of those out while the API
 * goes on to complete it would invite a duplicate retry. The refresh call
 * is a single indexed lookup, and the user is waiting on it before
 * anything else can happen: 10s.
 */
export const BACKEND_READ_TIMEOUT_MS = 30_000;
export const BACKEND_WRITE_TIMEOUT_MS = 60_000;
export const BACKEND_AUTH_TIMEOUT_MS = 10_000;

export function backendFetch(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  return fetch(`${backendUrl()}/api/v1/${path}`, { cache: "no-store", ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/** The status and `{ code, message }` body this app reports when the backend could not be reached or did not answer in time. */
export function backendFailure(error: unknown): { status: 502 | 504; body: { code: string; message: string } } {
  return isTimeoutError(error)
    ? { status: 504, body: { code: "BACKEND_TIMEOUT", message: "The server took too long to respond. Please try again." } }
    : { status: 502, body: { code: "BACKEND_UNAVAILABLE", message: "The server could not be reached. Please try again." } };
}
