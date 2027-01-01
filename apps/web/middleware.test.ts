/**
 * @jest-environment node
 */
import { NextRequest, type NextResponse } from "next/server";
import { middleware } from "./middleware";
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE, REQUEST_PATH_HEADER, SESSION_RETRY_COOKIE } from "./lib/auth-cookies";
import { resetSessionRefreshCacheForTests } from "./lib/session-refresh";

const ORIGIN = "http://localhost:3400";

function makeRequest(path: string, cookies: Record<string, string> = {}): NextRequest {
  const request = new NextRequest(`${ORIGIN}${path}`);
  for (const [name, value] of Object.entries(cookies)) request.cookies.set(name, value);
  return request;
}

type RefreshKind = "ok" | "rejected" | "rotating" | "down";

function refreshResponse(kind: RefreshKind): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (kind === "ok") {
    headers.append("Set-Cookie", `${REFRESH_TOKEN_COOKIE}=rotated-refresh; Path=/; HttpOnly`);
    return new Response(JSON.stringify({ data: { access_token: "fresh-access" } }), { status: 200, headers });
  }
  if (kind === "rotating") return new Response(JSON.stringify({ code: "AUTH_TOKEN_ROTATION_IN_PROGRESS" }), { status: 401, headers });
  if (kind === "down") return new Response("bad gateway", { status: 503 });
  return new Response(JSON.stringify({ code: "AUTH_TOKEN_REUSE_DETECTED" }), { status: 401, headers });
}

function mockRefresh(kind: RefreshKind): jest.Mock {
  const spy = jest.fn().mockImplementation(async () => refreshResponse(kind));
  global.fetch = spy as unknown as typeof fetch;
  return spy;
}

/** A cookie the response tells the browser to delete (empty value, already expired). */
function isCleared(response: NextResponse, name: string): boolean {
  const cookie = response.cookies.get(name);
  return cookie !== undefined && cookie.value === "" && (cookie.maxAge === 0 || (cookie.expires !== undefined && new Date(cookie.expires).getTime() <= Date.now()));
}

function locationOf(response: NextResponse): URL {
  return new URL(response.headers.get("location")!);
}

describe("middleware auth gate", () => {
  const originalFetch = global.fetch;
  beforeEach(() => {
    resetSessionRefreshCacheForTests();
    global.fetch = jest.fn().mockRejectedValue(new Error("no backend call expected")) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("redirects an unauthenticated visitor away from /workspaces/* to /login, preserving the intended path", async () => {
    const response = await middleware(makeRequest("/workspaces/abc/knowledge-packs"));
    expect(response.status).toBe(307);
    const location = locationOf(response);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("next")).toBe("/workspaces/abc/knowledge-packs");
  });

  it("audit remediation: `next` keeps the query string, so an OAuth return does not lose its token", async () => {
    const response = await middleware(makeRequest("/workspaces/abc/publishing/accounts/connect/meta?discoveryToken=tok-123&x=1"));
    expect(response.status).toBe(307);
    expect(locationOf(response).searchParams.get("next")).toBe("/workspaces/abc/publishing/accounts/connect/meta?discoveryToken=tok-123&x=1");
  });

  it("lets an authenticated visitor through to /workspaces/*, telling the page its own URL", async () => {
    const response = await middleware(makeRequest("/workspaces/abc/knowledge-packs?tab=a", { [ACCESS_TOKEN_COOKIE]: "some-token" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get(`x-middleware-request-${REQUEST_PATH_HEADER}`)).toBe("/workspaces/abc/knowledge-packs?tab=a");
  });

  it("overwrites a client-supplied request-path header", async () => {
    const request = new NextRequest(`${ORIGIN}/workspaces/abc`, { headers: { [REQUEST_PATH_HEADER]: "/workspaces/evil" } });
    request.cookies.set(ACCESS_TOKEN_COOKIE, "some-token");
    const response = await middleware(request);
    expect(response.headers.get(`x-middleware-request-${REQUEST_PATH_HEADER}`)).toBe("/workspaces/abc");
  });

  it("redirects an already-authenticated visitor away from /login to /workspaces", async () => {
    const response = await middleware(makeRequest("/login", { [ACCESS_TOKEN_COOKIE]: "some-token" }));
    expect(response.status).toBe(307);
    expect(locationOf(response).pathname).toBe("/workspaces");
  });

  it("sends an already-authenticated visitor on /login to a safe `next`, and never off-site", async () => {
    const onSite = await middleware(makeRequest(`/login?next=${encodeURIComponent("/workspaces/abc/blog?tab=seo")}`, { [ACCESS_TOKEN_COOKIE]: "t" }));
    expect(`${locationOf(onSite).pathname}${locationOf(onSite).search}`).toBe("/workspaces/abc/blog?tab=seo");

    const offSite = await middleware(makeRequest(`/login?next=${encodeURIComponent("//evil.example/x")}`, { [ACCESS_TOKEN_COOKIE]: "t" }));
    expect(locationOf(offSite).origin).toBe(ORIGIN);
    expect(locationOf(offSite).pathname).toBe("/workspaces");
  });

  it("lets an unauthenticated visitor reach /login", async () => {
    const response = await middleware(makeRequest("/login"));
    expect(response.status).toBe(200);
  });

  describe("audit remediation — silent refresh when only the refresh cookie is left", () => {
    it("refreshes instead of redirecting, sets both cookies, and passes the new token on to the page render", async () => {
      mockRefresh("ok");
      const response = await middleware(makeRequest("/workspaces/abc", { [REFRESH_TOKEN_COOKIE]: "still-valid-refresh" }));

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(response.cookies.get(ACCESS_TOKEN_COOKIE)?.value).toBe("fresh-access");
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)?.value).toBe("rotated-refresh");
      expect(response.headers.get("x-middleware-request-cookie")).toContain(`${ACCESS_TOKEN_COOKIE}=fresh-access`);
    });

    it("sets the auth cookies SameSite=Lax so they survive the OAuth return navigation", async () => {
      mockRefresh("ok");
      const response = await middleware(makeRequest("/workspaces/abc", { [REFRESH_TOKEN_COOKIE]: "still-valid-refresh" }));
      expect(response.cookies.get(ACCESS_TOKEN_COOKIE)).toMatchObject({ sameSite: "lax", httpOnly: true, path: "/" });
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)).toMatchObject({ sameSite: "lax", httpOnly: true, path: "/" });
    });

    it("forwards the browser's User-Agent on the refresh call", async () => {
      const spy = mockRefresh("ok");
      const request = new NextRequest(`${ORIGIN}/workspaces/abc`, { headers: { "user-agent": "Mozilla/5.0 (Test Browser)" } });
      request.cookies.set(REFRESH_TOKEN_COOKIE, "still-valid-refresh");
      await middleware(request);
      expect(spy.mock.calls[0][1].headers["User-Agent"]).toBe("Mozilla/5.0 (Test Browser)");
    });

    it("still redirects to /login when the refresh token is rejected, and drops the dead cookies", async () => {
      mockRefresh("rejected");
      const response = await middleware(makeRequest("/workspaces/abc", { [REFRESH_TOKEN_COOKIE]: "dead-refresh" }));

      expect(response.status).toBe(307);
      expect(locationOf(response).pathname).toBe("/login");
      expect(isCleared(response, REFRESH_TOKEN_COOKIE)).toBe(true);
    });

    it("redirects to /login but keeps the cookies when the backend cannot be reached", async () => {
      mockRefresh("down");
      const response = await middleware(makeRequest("/workspaces/abc", { [REFRESH_TOKEN_COOKIE]: "maybe-fine" }));

      expect(locationOf(response).pathname).toBe("/login");
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)).toBeUndefined();
    });
  });

  describe("audit remediation — a refresh that lost a race is retried, not signed out", () => {
    it("redirects once to the same URL (query included) and marks the retry", async () => {
      mockRefresh("rotating");
      const response = await middleware(makeRequest("/workspaces/abc/blog?tab=seo", { [REFRESH_TOKEN_COOKIE]: "racing-refresh" }));

      expect(response.status).toBe(307);
      expect(`${locationOf(response).pathname}${locationOf(response).search}`).toBe("/workspaces/abc/blog?tab=seo");
      expect(response.cookies.get(SESSION_RETRY_COOKIE)?.value).toBe("1");
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)).toBeUndefined();
    });

    it("does not redirect to the same URL a second time — loop guard", async () => {
      mockRefresh("rotating");
      const response = await middleware(makeRequest("/workspaces/abc", { [REFRESH_TOKEN_COOKIE]: "racing-refresh", [SESSION_RETRY_COOKIE]: "1" }));

      expect(locationOf(response).pathname).toBe("/login");
      // The session may well be alive: nothing is cleared.
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)).toBeUndefined();
    });
  });

  describe("audit remediation — /login?reason=session ends a refused session instead of bouncing", () => {
    it("REGRESSION: a revoked session with its access cookie still present gets the login form and both cookies cleared", async () => {
      mockRefresh("rejected");
      const response = await middleware(makeRequest("/login?reason=session&next=%2Fworkspaces%2Fabc", { [ACCESS_TOKEN_COOKIE]: "revoked-access", [REFRESH_TOKEN_COOKIE]: "revoked-refresh" }));

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(isCleared(response, ACCESS_TOKEN_COOKIE)).toBe(true);
      expect(isCleared(response, REFRESH_TOKEN_COOKIE)).toBe(true);
    });

    it("clears a lone access cookie without calling the backend (no refresh token to try)", async () => {
      const spy = mockRefresh("ok");
      const response = await middleware(makeRequest("/login?reason=session", { [ACCESS_TOKEN_COOKIE]: "revoked-access" }));

      expect(response.status).toBe(200);
      expect(isCleared(response, ACCESS_TOKEN_COOKIE)).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    });

    it("renders the form with no cookies at all", async () => {
      const response = await middleware(makeRequest("/login?reason=session"));
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
    });

    it("when only the access token was stale: new cookies, back to `next`, marked so the page cannot send it straight back", async () => {
      mockRefresh("ok");
      const response = await middleware(makeRequest(`/login?reason=session&next=${encodeURIComponent("/workspaces/abc/blog?tab=seo")}`, { [ACCESS_TOKEN_COOKIE]: "stale", [REFRESH_TOKEN_COOKIE]: "good-refresh" }));

      expect(response.status).toBe(307);
      expect(`${locationOf(response).pathname}${locationOf(response).search}`).toBe("/workspaces/abc/blog?tab=seo");
      expect(response.cookies.get(ACCESS_TOKEN_COOKIE)?.value).toBe("fresh-access");
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)?.value).toBe("rotated-refresh");
      expect(response.cookies.get(SESSION_RETRY_COOKIE)?.value).toBe("1");
    });

    it("never redirects off-site from `next`", async () => {
      mockRefresh("ok");
      const response = await middleware(makeRequest(`/login?reason=session&next=${encodeURIComponent("https://evil.example/")}`, { [REFRESH_TOKEN_COOKIE]: "good-refresh" }));
      expect(locationOf(response).origin).toBe(ORIGIN);
      expect(locationOf(response).pathname).toBe("/workspaces");
    });

    it("keeps the cookies and shows the form when the backend cannot be reached", async () => {
      mockRefresh("down");
      const response = await middleware(makeRequest("/login?reason=session", { [ACCESS_TOKEN_COOKIE]: "a", [REFRESH_TOKEN_COOKIE]: "r" }));

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(response.cookies.get(ACCESS_TOKEN_COOKIE)).toBeUndefined();
      expect(response.cookies.get(REFRESH_TOKEN_COOKIE)).toBeUndefined();
    });

    it("retries once when the refresh is mid-rotation, then settles on the form", async () => {
      mockRefresh("rotating");
      const first = await middleware(makeRequest("/login?reason=session&next=%2Fworkspaces%2Fabc", { [ACCESS_TOKEN_COOKIE]: "a", [REFRESH_TOKEN_COOKIE]: "r" }));
      expect(first.status).toBe(307);
      expect(`${locationOf(first).pathname}${locationOf(first).search}`).toBe("/login?reason=session&next=%2Fworkspaces%2Fabc");
      expect(first.cookies.get(SESSION_RETRY_COOKIE)?.value).toBe("1");

      const second = await middleware(makeRequest("/login?reason=session&next=%2Fworkspaces%2Fabc", { [ACCESS_TOKEN_COOKIE]: "a", [REFRESH_TOKEN_COOKIE]: "r", [SESSION_RETRY_COOKIE]: "1" }));
      expect(second.status).toBe(200);
      expect(second.headers.get("location")).toBeNull();
    });
  });

  /**
   * Drives middleware the way a browser would — following redirects and
   * applying Set-Cookie — from every combination of cookies, against every
   * backend verdict, and asserts the walk ends (a rendered page) within a
   * few hops. A signed-in page whose access token the backend refuses is
   * modelled as lib/server-api.ts behaves: redirect to /login?reason=session
   * unless the retry cookie is present, in which case it renders an error.
   */
  describe("audit remediation — no redirect loop in any combination of cookie states", () => {
    const starts = ["/workspaces/abc?x=1", "/login", "/login?next=%2Fworkspaces%2Fabc", "/login?reason=session&next=%2Fworkspaces%2Fabc%3Fx%3D1", "/login?next=%2Flogin%3Freason%3Dsession"];
    const cookieStates: Record<string, string>[] = [];
    for (const access of [false, true]) for (const refresh of [false, true]) for (const retry of [false, true]) {
      cookieStates.push({ ...(access ? { [ACCESS_TOKEN_COOKIE]: "a" } : {}), ...(refresh ? { [REFRESH_TOKEN_COOKIE]: "r" } : {}), ...(retry ? { [SESSION_RETRY_COOKIE]: "1" } : {}) });
    }
    const kinds: RefreshKind[] = ["ok", "rejected", "rotating", "down"];
    const cases = starts.flatMap((start) => cookieStates.flatMap((cookies) => kinds.flatMap((kind) => [true, false].map((pageAccepts) => ({ start, cookies, kind, pageAccepts })))));

    it.each(cases)("$start $cookies refresh=$kind pageAccepts=$pageAccepts", async ({ start, cookies, kind, pageAccepts }) => {
      mockRefresh(kind);
      const jar = new Map(Object.entries(cookies));
      let url = start;
      let hops = 0;
      for (;;) {
        resetSessionRefreshCacheForTests();
        const response = await middleware(makeRequest(url, Object.fromEntries(jar)));
        for (const cookie of response.cookies.getAll()) {
          if (cookie.value === "") jar.delete(cookie.name);
          else jar.set(cookie.name, cookie.value);
        }
        let next: string | null = null;
        if (response.status === 307) {
          const location = locationOf(response);
          expect(location.origin).toBe(ORIGIN);
          next = `${location.pathname}${location.search}`;
        } else if (url.startsWith("/workspaces") && !pageAccepts && !jar.has(SESSION_RETRY_COOKIE)) {
          // The page's serverGet got a 401 from the backend.
          next = `/login?reason=session&next=${encodeURIComponent(url)}`;
        }
        if (next === null) break;
        url = next;
        hops += 1;
        expect(hops).toBeLessThanOrEqual(6);
      }
      // Wherever it ended, it ended on a rendered page.
      expect(url.startsWith("/login") || url.startsWith("/workspaces")).toBe(true);
    }, 15_000);
  });
});
