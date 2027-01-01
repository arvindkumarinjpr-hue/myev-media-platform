/**
 * @jest-environment node
 *
 * Route Handlers use next/server's Request/Response Web APIs, which
 * jsdom (this project's default test environment) doesn't provide —
 * Node's own global environment does, natively.
 *
 * Regression coverage for the STAGING UNEXPECTED LOGOUT investigation: the
 * access-token cookie's own Max-Age (900s) matches the backend JWT's TTL
 * exactly, so once it elapses the browser stops sending the cookie
 * entirely — it isn't merely rejected by the backend, it's simply absent
 * from the request this route handler sees. The route previously
 * short-circuited to a 401 the instant `accessToken` was falsy, before
 * ever attempting a refresh — silently defeating the refresh_token retry
 * this same file otherwise fully implements for a present-but-401 access
 * token, and throwing an actively used session to /login roughly every 15
 * minutes despite a perfectly valid, unexpired refresh_token.
 */
import { NextRequest } from "next/server";
import { DELETE, GET, POST, PUT } from "./route";
import { resetSessionRefreshCacheForTests } from "../../../../lib/session-refresh";
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from "../../../../lib/auth-cookies";

const mockCookieStore = new Map<string, string>();

jest.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (mockCookieStore.has(name) ? { value: mockCookieStore.get(name) } : undefined),
  }),
}));

function makeRequest(path = "workspaces"): NextRequest {
  return new NextRequest(`https://staging.myevmedia.com/api/backend/${path}`);
}

function jsonResponse(body: unknown, status: number, setCookie?: string): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (setCookie) headers.append("set-cookie", setCookie);
  return new Response(JSON.stringify(body), { status, headers });
}

// The GET/POST/... exports are typed Promise<Response> (the base Web API
// type, not NextResponse) — even though a NextResponse is what's actually
// returned at runtime, so its .cookies accessor isn't visible statically.
// Read the same Set-Cookie header the browser itself would see instead.
function setCookieValue(res: Response, name: string): string | undefined {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return raw?.match(new RegExp(`${name}=([^;]+)`))?.[1];
}

describe("GET /api/backend/[...path] — access-token refresh-on-401/absent", () => {
  let fetchSpy: jest.Mock;

  beforeEach(() => {
    mockCookieStore.clear();
    resetSessionRefreshCacheForTests();
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
  });

  it("passes a valid access token straight through — no refresh attempted", async () => {
    mockCookieStore.set(ACCESS_TOKEN_COOKIE, "valid-access-token");
    fetchSpy.mockResolvedValue(jsonResponse({ data: [] }, 200));

    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("a present-but-rejected access token triggers exactly one refresh, then retries and succeeds (pre-existing behavior, unchanged)", async () => {
    mockCookieStore.set(ACCESS_TOKEN_COOKIE, "expired-access-token");
    mockCookieStore.set(REFRESH_TOKEN_COOKIE, "valid-refresh-token");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_EXPIRED" }, 401)) // first doFetch
      .mockResolvedValueOnce(jsonResponse({ data: { access_token: "new-access-token" } }, 200, `${REFRESH_TOKEN_COOKIE}=new-refresh-token; Path=/`)) // refresh call
      .mockResolvedValueOnce(jsonResponse({ data: [] }, 200)); // retried doFetch

    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(setCookieValue(res, ACCESS_TOKEN_COOKIE)).toBe("new-access-token");
    expect(setCookieValue(res, REFRESH_TOKEN_COOKIE)).toBe("new-refresh-token");
  });

  it("a present-but-rejected access token with no working refresh returns the original 401 (pre-existing behavior, unchanged)", async () => {
    mockCookieStore.set(ACCESS_TOKEN_COOKIE, "expired-access-token");
    // No refresh_token cookie set at all.
    fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_EXPIRED" }, 401));

    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("AUTH_TOKEN_EXPIRED");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("REGRESSION: an ABSENT access token (browser already purged it past its own Max-Age) still attempts a refresh, and succeeds with a valid refresh_token", async () => {
    mockCookieStore.set(REFRESH_TOKEN_COOKIE, "valid-refresh-token");
    // No access-token cookie set at all — this is the exact browser state
    // once ~900s have elapsed since login/last refresh.
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ data: { access_token: "new-access-token" } }, 200, `${REFRESH_TOKEN_COOKIE}=new-refresh-token; Path=/`)) // refresh call
      .mockResolvedValueOnce(jsonResponse({ data: [{ publicId: "ws-1" }] }, 200)); // retried doFetch

    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

    expect(res.status).toBe(200);
    // Exactly two calls: refresh, then the retried request — never a
    // wasted doFetch against a token that was never there.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(setCookieValue(res, ACCESS_TOKEN_COOKIE)).toBe("new-access-token");
    const body = await res.json();
    expect(body.data).toEqual([{ publicId: "ws-1" }]);
  });

  it("an absent access token with no refresh_token either returns AUTH_TOKEN_INVALID 401 (genuinely signed out — unchanged)", async () => {
    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).toBe("AUTH_TOKEN_INVALID");
    // No backend call at all — nothing to even attempt refreshing with.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an absent access token with an invalid/expired refresh_token also returns AUTH_TOKEN_INVALID 401", async () => {
    mockCookieStore.set(REFRESH_TOKEN_COOKIE, "stale-refresh-token");
    fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_REUSE_DETECTED" }, 401));

    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).toBe("AUTH_TOKEN_INVALID");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("still rejects a path-traversal segment before ever touching cookies/fetch", async () => {
    const res = await GET(makeRequest("workspaces/.."), { params: Promise.resolve({ path: ["workspaces", ".."] }) });

    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([["a/b"], ["a\\b"], ["a?b"], ["a#b"], ["a%2fb"], ["."], ["a b"], [""]])("audit remediation: rejects the unsafe path segment %j", async (segment) => {
    mockCookieStore.set(ACCESS_TOKEN_COOKIE, "valid-access-token");
    const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces", segment] }) });
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("audit remediation: PUT is proxied (it used to 405)", async () => {
    mockCookieStore.set(ACCESS_TOKEN_COOKIE, "valid-access-token");
    fetchSpy.mockResolvedValue(jsonResponse({ data: { ok: true } }, 200));
    // Updated with the CSRF hardening: a write must now declare JSON and
    // come from this app's own origin, as every real call from
    // lib/api-client.ts does. (This request used to carry neither.)
    const request = new NextRequest("http://localhost:3400/api/backend/workspaces/w1/publishing/accounts/a1/credential", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3400" },
      body: JSON.stringify({ secret: "x" }),
    });

    const res = await PUT(request, { params: Promise.resolve({ path: ["workspaces", "w1", "publishing", "accounts", "a1", "credential"] }) });

    expect(res.status).toBe(200);
    expect(fetchSpy.mock.calls[0][1].method).toBe("PUT");
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/api\/v1\/workspaces\/w1\/publishing\/accounts\/a1\/credential$/);
  });

  it("audit remediation: concurrent requests with an expired access token share ONE refresh call", async () => {
    mockCookieStore.set(REFRESH_TOKEN_COOKIE, "shared-refresh-token");
    let refreshCalls = 0;
    fetchSpy.mockImplementation(async (url: string) => {
      if (String(url).endsWith("/auth/refresh")) {
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jsonResponse({ data: { access_token: "new-access-token" } }, 200, `${REFRESH_TOKEN_COOKIE}=new-refresh-token; Path=/`);
      }
      return jsonResponse({ data: [] }, 200);
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) })),
    );

    expect(refreshCalls).toBe(1);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(setCookieValue(res, ACCESS_TOKEN_COOKIE)).toBe("new-access-token");
    }
  });

  describe("audit remediation — a session the backend has refused is ended, not left to bounce", () => {
    function clearsCookie(res: Response, name: string): boolean {
      return res.headers.getSetCookie().some((c) => c.startsWith(`${name}=;`) && /Expires=Thu, 01 Jan 1970|Max-Age=0/i.test(c));
    }

    it("REGRESSION: revoked access token + refused refresh token → 401 with both cookies cleared", async () => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "revoked-access-token");
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "revoked-refresh-token");
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({ code: "AUTH_SESSION_REVOKED", message: "Session revoked." }, 401))
        .mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_INVALID" }, 401));

      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("AUTH_SESSION_REVOKED");
      expect(clearsCookie(res, ACCESS_TOKEN_COOKIE)).toBe(true);
      expect(clearsCookie(res, REFRESH_TOKEN_COOKIE)).toBe(true);
    });

    it("rejected access token and no refresh cookie at all → cookies cleared", async () => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "revoked-access-token");
      fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_EXPIRED" }, 401));

      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

      expect(res.status).toBe(401);
      expect(clearsCookie(res, ACCESS_TOKEN_COOKIE)).toBe(true);
      expect(clearsCookie(res, REFRESH_TOKEN_COOKIE)).toBe(true);
    });

    it("absent access token + refused refresh token → cookies cleared", async () => {
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "stale-refresh-token");
      fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_REUSE_DETECTED" }, 401));

      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

      expect(res.status).toBe(401);
      expect(clearsCookie(res, REFRESH_TOKEN_COOKIE)).toBe(true);
    });

    it("a non-401 error (403, 404, 500) never touches the cookies", async () => {
      for (const status of [403, 404, 500]) {
        mockCookieStore.set(ACCESS_TOKEN_COOKIE, "valid-access-token");
        fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "X" }, status));
        const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });
        expect(res.status).toBe(status);
        expect(res.headers.getSetCookie()).toEqual([]);
      }
    });
  });

  describe("audit remediation — a refresh that lost a race is not a sign-out", () => {
    it("returns 401 AUTH_REFRESH_IN_PROGRESS and leaves the cookies alone", async () => {
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "racing-refresh-token");
      fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_ROTATION_IN_PROGRESS" }, 401));

      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("AUTH_REFRESH_IN_PROGRESS");
      expect(res.headers.getSetCookie()).toEqual([]);
    });

    it("an unreachable backend during refresh is a 502, not a sign-out", async () => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "expired-access-token");
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "probably-fine");
      fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_EXPIRED" }, 401)).mockRejectedValueOnce(new TypeError("fetch failed"));

      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });

      expect(res.status).toBe(502);
      expect((await res.json()).code).toBe("BACKEND_UNAVAILABLE");
      expect(res.headers.getSetCookie()).toEqual([]);
    });

    it("forwards the browser's User-Agent on the refresh call", async () => {
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "valid-refresh-token");
      fetchSpy
        .mockResolvedValueOnce(jsonResponse({ data: { access_token: "new-access-token" } }, 200, `${REFRESH_TOKEN_COOKIE}=new-refresh-token; Path=/`))
        .mockResolvedValueOnce(jsonResponse({ data: [] }, 200));
      const request = new NextRequest("https://staging.myevmedia.com/api/backend/workspaces", { headers: { "user-agent": "Mozilla/5.0 (Test Browser)" } });

      await GET(request, { params: Promise.resolve({ path: ["workspaces"] }) });

      expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/auth\/refresh$/);
      expect(fetchSpy.mock.calls[0][1].headers["User-Agent"]).toBe("Mozilla/5.0 (Test Browser)");
    });
  });

  describe("audit remediation — CSRF: writes must be same-origin JSON", () => {
    const url = "https://staging.myevmedia.com/api/backend/workspaces/w1/projects";
    const params = { params: Promise.resolve({ path: ["workspaces", "w1", "projects"] }) };
    const sameOrigin = { Origin: "https://staging.myevmedia.com", "Content-Type": "application/json" };

    beforeEach(() => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "valid-access-token");
      fetchSpy.mockResolvedValue(jsonResponse({ data: { ok: true } }, 201));
    });

    it("forwards a same-origin JSON POST", async () => {
      const res = await POST(new NextRequest(url, { method: "POST", headers: sameOrigin, body: JSON.stringify({ name: "p" }) }), params);
      expect(res.status).toBe(201);
      expect(fetchSpy.mock.calls[0][1].body).toBe(JSON.stringify({ name: "p" }));
      expect(fetchSpy.mock.calls[0][1].headers["Content-Type"]).toBe("application/json");
    });

    it("forwards a same-origin POST with no body (e.g. approve/publish)", async () => {
      const res = await POST(new NextRequest(url, { method: "POST", headers: { Origin: "https://staging.myevmedia.com" } }), params);
      expect(res.status).toBe(201);
      expect(fetchSpy.mock.calls[0][1].body).toBeUndefined();
    });

    it("forwards a same-origin DELETE", async () => {
      const res = await DELETE(new NextRequest(url, { method: "DELETE", headers: { Origin: "https://staging.myevmedia.com" } }), params);
      expect(res.status).toBe(201);
      expect(fetchSpy.mock.calls[0][1].method).toBe("DELETE");
    });

    it.each([
      ["another site's Origin", { Origin: "https://evil.example", "Content-Type": "application/json" }],
      ["an opaque Origin (sandboxed frame)", { Origin: "null", "Content-Type": "application/json" }],
      ["no Origin and no Referer", { "Content-Type": "application/json" }],
      ["another site's Referer", { Referer: "https://evil.example/page", "Content-Type": "application/json" }],
    ])("rejects a POST with %s — 403, backend never called", async (_label, headers) => {
      const res = await POST(new NextRequest(url, { method: "POST", headers, body: JSON.stringify({ name: "p" }) }), params);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "CSRF_ORIGIN_MISMATCH", message: expect.any(String) });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"])(
      "rejects a same-origin POST whose body is declared as %s (the types a cross-site form can send)",
      async (contentType) => {
        const res = await POST(new NextRequest(url, { method: "POST", headers: { Origin: "https://staging.myevmedia.com", "Content-Type": contentType }, body: JSON.stringify({ name: "p" }) }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("CSRF_CONTENT_TYPE");
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );

    it("a cross-site DELETE is rejected too", async () => {
      const res = await DELETE(new NextRequest(url, { method: "DELETE", headers: { Origin: "https://evil.example" } }), params);
      expect(res.status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("GET is not subject to the origin check (top-level navigations and plain reads carry no Origin)", async () => {
      const res = await GET(new NextRequest(url), params);
      expect(res.status).toBe(201);
    });
  });

  describe("audit remediation — body size cap and backend timeouts", () => {
    const url = "https://staging.myevmedia.com/api/backend/workspaces/w1/projects";
    const params = { params: Promise.resolve({ path: ["workspaces", "w1", "projects"] }) };
    const headers = { Origin: "https://staging.myevmedia.com", "Content-Type": "application/json" };

    beforeEach(() => mockCookieStore.set(ACCESS_TOKEN_COOKIE, "valid-access-token"));

    it("rejects on a too-large Content-Length without reading the body — 413", async () => {
      const res = await POST(new NextRequest(url, { method: "POST", headers: { ...headers, "Content-Length": String(1024 * 1024 + 1) }, body: "{}" }), params);
      expect(res.status).toBe(413);
      expect((await res.json()).code).toBe("REQUEST_TOO_LARGE");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects an over-limit body even when Content-Length does not say so — 413", async () => {
      const res = await POST(new NextRequest(url, { method: "POST", headers, body: JSON.stringify({ body: "x".repeat(1024 * 1024) }) }), params);
      expect(res.status).toBe(413);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("accepts the largest legitimate body (a 200,000-character article)", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ data: {} }, 200));
      const res = await POST(new NextRequest(url, { method: "POST", headers, body: JSON.stringify({ body: "é".repeat(200_000) }) }), params);
      expect(res.status).toBe(200);
    });

    it("every backend call carries a timeout signal", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ data: [] }, 200));
      await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });
      expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    });

    it("a backend timeout is a clean 504", async () => {
      fetchSpy.mockRejectedValue(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });
      expect(res.status).toBe(504);
      expect(await res.json()).toMatchObject({ code: "BACKEND_TIMEOUT", message: expect.any(String) });
    });

    it("an unreachable backend is a clean 502", async () => {
      fetchSpy.mockRejectedValue(new TypeError("fetch failed"));
      const res = await GET(makeRequest(), { params: Promise.resolve({ path: ["workspaces"] }) });
      expect(res.status).toBe(502);
    });
  });
});
