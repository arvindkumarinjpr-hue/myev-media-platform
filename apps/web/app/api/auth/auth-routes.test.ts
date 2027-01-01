/**
 * @jest-environment node
 *
 * The auth route handlers: CSRF gate, body cap, timeouts, and the headers
 * that identify the user (not this server) to the backend.
 */
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from "../../../lib/auth-cookies";
import { POST as login } from "./login/route";
import { POST as logout } from "./logout/route";
import { POST as forgotPassword } from "./forgot-password/route";
import { POST as resetPassword } from "./reset-password/route";

const mockCookieStore = new Map<string, string>();

jest.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (mockCookieStore.has(name) ? { value: mockCookieStore.get(name) } : undefined),
  }),
}));

const ORIGIN = "https://staging.myevmedia.com";
const UA = "Mozilla/5.0 (Test Browser)";

function post(path: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/api/auth/${path}`, {
    method: "POST",
    headers: { Origin: ORIGIN, "User-Agent": UA, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function jsonResponse(body: unknown, status: number, setCookie?: string): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (setCookie) headers.append("set-cookie", setCookie);
  return new Response(JSON.stringify(body), { status, headers });
}

function clearsCookie(res: Response, name: string): boolean {
  return res.headers.getSetCookie().some((c) => c.startsWith(`${name}=;`));
}

describe("auth route handlers", () => {
  const originalFetch = global.fetch;
  let fetchSpy: jest.Mock;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    mockCookieStore.clear();
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = originalFetch;
    errorSpy.mockRestore();
  });

  describe("POST /api/auth/login", () => {
    const credentials = { email: "a@example.com", password: "a-test-password" };

    it("signs in, sets both cookies SameSite=Lax, and forwards the browser's User-Agent", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ data: { access_token: "acc", user: { publicId: "u1" } } }, 200, `${REFRESH_TOKEN_COOKIE}=ref; Path=/api/v1/auth; HttpOnly; SameSite=Strict`));

      const res = await login(post("login", credentials));

      expect(res.status).toBe(200);
      const cookies = res.headers.getSetCookie();
      expect(cookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=acc`))).toMatch(/SameSite=lax/i);
      expect(cookies.find((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=ref`))).toMatch(/SameSite=lax/i);
      expect(cookies.every((c) => /HttpOnly/i.test(c))).toBe(true);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(String(url)).toMatch(/\/api\/v1\/auth\/login$/);
      expect(init.headers["User-Agent"]).toBe(UA);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      // The access token never reaches the browser's JavaScript.
      expect(JSON.stringify(await res.json())).not.toContain("acc");
    });

    it.each([
      ["another site's Origin", { Origin: "https://evil.example" }],
      ["an opaque Origin", { Origin: "null" }],
    ])("rejects a login posted with %s (login CSRF) — 403, backend never called", async (_label, headers) => {
      const res = await login(post("login", credentials, headers));
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("CSRF_ORIGIN_MISMATCH");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects a login with neither Origin nor Referer", async () => {
      const request = new Request(`${ORIGIN}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(credentials) });
      expect((await login(request)).status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects a form-encoded login — the old handler parsed any body as JSON", async () => {
      const res = await login(post("login", credentials, { "Content-Type": "text/plain" }));
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("CSRF_CONTENT_TYPE");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects an oversized body — 413", async () => {
      const res = await login(post("login", { ...credentials, padding: "x".repeat(1024 * 1024) }));
      expect(res.status).toBe(413);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("still validates the fields — 400", async () => {
      expect((await login(post("login", { email: "a@example.com" }))).status).toBe(400);
      expect((await login(post("login", ["not", "an", "object"]))).status).toBe(400);
    });

    it("relays a backend rejection unchanged and sets no cookie", async () => {
      fetchSpy.mockResolvedValue(jsonResponse({ code: "AUTH_INVALID_CREDENTIALS", message: "Invalid email or password." }, 401));
      const res = await login(post("login", credentials));
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie()).toEqual([]);
    });

    it("a backend timeout is a clean 504", async () => {
      fetchSpy.mockRejectedValue(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
      const res = await login(post("login", credentials));
      expect(res.status).toBe(504);
      expect(await res.json()).toMatchObject({ code: "BACKEND_TIMEOUT", message: expect.any(String) });
    });
  });

  describe("POST /api/auth/logout", () => {
    it("revokes the backend session (with the user's User-Agent) and clears both cookies", async () => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "acc");
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "ref");
      fetchSpy.mockResolvedValue(jsonResponse({ data: { success: true } }, 200));

      const res = await logout(post("logout"));

      expect(res.status).toBe(200);
      expect(clearsCookie(res, ACCESS_TOKEN_COOKIE)).toBe(true);
      expect(clearsCookie(res, REFRESH_TOKEN_COOKIE)).toBe(true);
      const init = fetchSpy.mock.calls[0][1];
      expect(init.headers.Authorization).toBe("Bearer acc");
      expect(init.headers.Cookie).toBe(`${REFRESH_TOKEN_COOKIE}=ref`);
      expect(init.headers["User-Agent"]).toBe(UA);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it.each([
      ["the backend is unreachable", () => Promise.reject(new TypeError("fetch failed"))],
      ["the backend times out", () => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }))],
      ["the backend answers 500", () => Promise.resolve(jsonResponse({ code: "X" }, 500))],
    ])("still clears the cookies and reports success when %s — and logs it instead of swallowing it", async (_label, outcome) => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "acc");
      mockCookieStore.set(REFRESH_TOKEN_COOKIE, "ref");
      fetchSpy.mockImplementation(outcome);

      const res = await logout(post("logout"));

      expect(res.status).toBe(200);
      expect(clearsCookie(res, ACCESS_TOKEN_COOKIE)).toBe(true);
      expect(clearsCookie(res, REFRESH_TOKEN_COOKIE)).toBe(true);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      // Never the tokens themselves.
      expect(String(errorSpy.mock.calls[0][0])).not.toMatch(/acc|ref\b/);
    });

    it("clears cookies without a backend call when there is no session to revoke", async () => {
      const res = await logout(post("logout"));
      expect(res.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects a cross-site logout — 403, session untouched", async () => {
      mockCookieStore.set(ACCESS_TOKEN_COOKIE, "acc");
      const res = await logout(post("logout", undefined, { Origin: "https://evil.example" }));
      expect(res.status).toBe(403);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("forgot-password / reset-password", () => {
    it("forward a same-origin JSON request with a timeout", async () => {
      fetchSpy.mockImplementation(async () => jsonResponse({ data: { message: "ok" } }, 200));
      expect((await forgotPassword(post("forgot-password", { email: "a@example.com" }))).status).toBe(200);
      expect((await resetPassword(post("reset-password", { token: "t", newPassword: "a-new-test-password" }))).status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      for (const call of fetchSpy.mock.calls) expect(call[1].signal).toBeInstanceOf(AbortSignal);
    });

    it("reject cross-site requests — 403", async () => {
      expect((await forgotPassword(post("forgot-password", { email: "a@example.com" }, { Origin: "https://evil.example" }))).status).toBe(403);
      expect((await resetPassword(post("reset-password", { token: "t", newPassword: "a-new-test-password" }, { Origin: "https://evil.example" }))).status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("map a backend timeout to 504", async () => {
      fetchSpy.mockRejectedValue(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
      expect((await forgotPassword(post("forgot-password", { email: "a@example.com" }))).status).toBe(504);
      expect((await resetPassword(post("reset-password", { token: "t", newPassword: "a-new-test-password" }))).status).toBe(504);
    });
  });
});
