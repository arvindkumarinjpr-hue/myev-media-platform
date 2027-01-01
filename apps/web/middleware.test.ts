/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";
import { middleware } from "./middleware";
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from "./lib/auth-cookies";
import { resetSessionRefreshCacheForTests } from "./lib/session-refresh";

describe("middleware auth gate", () => {
  it("redirects an unauthenticated visitor away from /workspaces/* to /login, preserving the intended path", async () => {
    const request = new NextRequest("http://localhost:3400/workspaces/abc/knowledge-packs");
    const response = await middleware(request);
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("next")).toBe("/workspaces/abc/knowledge-packs");
  });

  it("lets an authenticated visitor through to /workspaces/*", async () => {
    const request = new NextRequest("http://localhost:3400/workspaces/abc/knowledge-packs");
    request.cookies.set(ACCESS_TOKEN_COOKIE, "some-token");
    const response = await middleware(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("redirects an already-authenticated visitor away from /login to /workspaces", async () => {
    const request = new NextRequest("http://localhost:3400/login");
    request.cookies.set(ACCESS_TOKEN_COOKIE, "some-token");
    const response = await middleware(request);
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/workspaces");
  });

  it("lets an unauthenticated visitor reach /login", async () => {
    const request = new NextRequest("http://localhost:3400/login");
    const response = await middleware(request);
    expect(response.status).toBe(200);
  });

  describe("audit remediation — silent refresh when only the refresh cookie is left", () => {
    const originalFetch = global.fetch;
    beforeEach(() => resetSessionRefreshCacheForTests());
    afterEach(() => {
      global.fetch = originalFetch;
    });

    function refreshResponse(ok: boolean): Response {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (ok) headers.append("Set-Cookie", `${REFRESH_TOKEN_COOKIE}=rotated-refresh; Path=/; HttpOnly`);
      return new Response(JSON.stringify(ok ? { data: { access_token: "fresh-access" } } : { code: "AUTH_TOKEN_INVALID" }), { status: ok ? 200 : 401, headers });
    }

    it("refreshes instead of redirecting, sets both cookies, and passes the new token on to the page render", async () => {
      global.fetch = jest.fn().mockResolvedValue(refreshResponse(true)) as unknown as typeof fetch;
      const request = new NextRequest("http://localhost:3400/workspaces/abc");
      request.cookies.set(REFRESH_TOKEN_COOKIE, "still-valid-refresh");

      const response = await middleware(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(response.cookies.get(ACCESS_TOKEN_COOKIE)?.value).toBe("fresh-access");
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)?.value).toBe("rotated-refresh");
      expect(response.headers.get("x-middleware-request-cookie")).toContain(`${ACCESS_TOKEN_COOKIE}=fresh-access`);
    });

    it("still redirects to /login when the refresh token is rejected", async () => {
      global.fetch = jest.fn().mockResolvedValue(refreshResponse(false)) as unknown as typeof fetch;
      const request = new NextRequest("http://localhost:3400/workspaces/abc");
      request.cookies.set(REFRESH_TOKEN_COOKIE, "dead-refresh");

      const response = await middleware(request);

      expect(response.status).toBe(307);
      expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
    });
  });
});
