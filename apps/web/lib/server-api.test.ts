/**
 * @jest-environment node
 */
import { ACCESS_TOKEN_COOKIE, REQUEST_PATH_HEADER, SESSION_RETRY_COOKIE } from "./auth-cookies";
import { ApiError } from "./errors";
import { serverGet } from "./server-api";

const mockCookieStore = new Map<string, string>();
const mockHeaderStore = new Map<string, string>();

jest.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (mockCookieStore.has(name) ? { value: mockCookieStore.get(name) } : undefined) }),
  headers: async () => ({ get: (name: string) => mockHeaderStore.get(name) ?? null }),
}));

// The real redirect()/notFound() throw framework-internal errors; these
// stand-ins throw something a test can read.
jest.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(`REDIRECT ${url}`), { redirectTo: url });
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function failureOf(promise: Promise<unknown>): Promise<Error & { redirectTo: string; status?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { redirectTo: string; status?: number };
  }
  throw new Error("expected the call to fail");
}

describe("serverGet", () => {
  const originalFetch = global.fetch;
  let fetchSpy: jest.Mock;

  beforeEach(() => {
    mockCookieStore.clear();
    mockHeaderStore.clear();
    mockCookieStore.set(ACCESS_TOKEN_COOKIE, "acc");
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("calls the backend with the bearer token, the workspace header and a timeout", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ data: { name: "W" } }, 200));
    await expect(serverGet("workspaces", "ws-1", "permissions", "me")).resolves.toEqual({ name: "W" });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/workspaces\/ws-1\/permissions\/me$/);
    expect(init.headers).toMatchObject({ Authorization: "Bearer acc", "X-Workspace-Id": "ws-1" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  describe("audit remediation — route params are validated before they reach the backend URL", () => {
    // What Next.js hands a page for /workspaces/x%2F..%2F..%2Fhealth and friends.
    it.each(["x/../../health", "..", ".", "a/b", "a\\b", "a?b=1", "a#b", "a%2fb", "a b", ""])("treats the workspace id %j as not found and never sends the token", async (workspaceId) => {
      await expect(serverGet("workspaces", workspaceId)).rejects.toThrow("NOT_FOUND");
      await expect(serverGet("workspaces", workspaceId, "permissions", "me")).rejects.toThrow("NOT_FOUND");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("accepts a UUID", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ data: {} }, 200));
      await serverGet("workspaces", "0b1f6a3e-5c1d-4c57-9f5e-2a1d3b4c5d6e");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("audit remediation — a refused session goes to the place that can clear its cookies", () => {
    it("401 → redirect to /login?reason=session with the current URL (query included) as `next`", async () => {
      mockHeaderStore.set(REQUEST_PATH_HEADER, "/workspaces/ws-1/publishing/accounts?connected=youtube");
      fetchSpy.mockResolvedValue(jsonResponse({ code: "AUTH_SESSION_REVOKED", message: "Revoked." }, 401));

      const error = await failureOf(serverGet("workspaces", "ws-1"));

      const target = new URL(error.redirectTo, "http://x");
      expect(target.pathname).toBe("/login");
      expect(target.searchParams.get("reason")).toBe("session");
      expect(target.searchParams.get("next")).toBe("/workspaces/ws-1/publishing/accounts?connected=youtube");
    });

    it("no access cookie at all → same redirect, no backend call", async () => {
      mockCookieStore.clear();
      const error = await failureOf(serverGet("workspaces"));
      expect(error.redirectTo).toBe("/login?reason=session");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("never builds an off-site `next` from the request-path header", async () => {
      mockHeaderStore.set(REQUEST_PATH_HEADER, "//evil.example/x");
      fetchSpy.mockResolvedValue(jsonResponse({ code: "AUTH_TOKEN_INVALID" }, 401));
      const error = await failureOf(serverGet("workspaces"));
      expect(error.redirectTo).toBe("/login?reason=session");
    });

    it("loop guard: right after an automatic recovery a 401 is thrown to the error boundary, not redirected again", async () => {
      mockCookieStore.set(SESSION_RETRY_COOKIE, "1");
      fetchSpy.mockResolvedValue(jsonResponse({ code: "AUTH_TOKEN_INVALID", message: "Nope." }, 401));

      const error = await failureOf(serverGet("workspaces"));

      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(401);
    });
  });

  it("other backend errors are thrown as ApiError, unchanged", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ code: "WORKSPACE_NOT_FOUND", message: "No." }, 404));
    await expect(serverGet("workspaces", "ws-1")).rejects.toMatchObject({ status: 404, code: "WORKSPACE_NOT_FOUND" });
  });

  it("a backend timeout is a 504 ApiError, not a hung render", async () => {
    fetchSpy.mockRejectedValue(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    await expect(serverGet("workspaces")).rejects.toMatchObject({ status: 504, code: "BACKEND_TIMEOUT" });
  });
});
