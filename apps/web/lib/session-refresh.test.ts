/**
 * @jest-environment node
 */
import { REFRESH_TOKEN_COOKIE } from "./auth-cookies";
import { refreshSession, resetSessionRefreshCacheForTests, sessionRefreshCacheSizeForTests } from "./session-refresh";

function jsonResponse(body: unknown, status: number, setCookie?: string): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (setCookie) headers.append("set-cookie", setCookie);
  return new Response(JSON.stringify(body), { status, headers });
}

describe("refreshSession", () => {
  const originalFetch = global.fetch;
  let fetchSpy: jest.Mock;

  beforeEach(() => {
    resetSessionRefreshCacheForTests();
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it("no token → rejected, without a backend call", async () => {
    await expect(refreshSession(undefined)).resolves.toEqual({ status: "rejected" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("success → refreshed, with the rotated refresh token", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ data: { access_token: "new-access" } }, 200, `${REFRESH_TOKEN_COOKIE}=new-refresh; Path=/; HttpOnly`));
    await expect(refreshSession("old")).resolves.toEqual({ status: "refreshed", accessToken: "new-access", refreshTokenValue: "new-refresh" });
  });

  it("AUTH_TOKEN_ROTATION_IN_PROGRESS → rotating, distinct from a real failure", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ code: "AUTH_TOKEN_ROTATION_IN_PROGRESS" }, 401));
    await expect(refreshSession("old")).resolves.toEqual({ status: "rotating" });
  });

  it.each(["AUTH_TOKEN_INVALID", "AUTH_TOKEN_EXPIRED", "AUTH_TOKEN_REUSE_DETECTED"])("401 %s → rejected", async (code) => {
    fetchSpy.mockResolvedValue(jsonResponse({ code }, 401));
    await expect(refreshSession("old")).resolves.toEqual({ status: "rejected" });
  });

  it.each([429, 500, 503])("HTTP %i → unavailable (says nothing about the token)", async (status) => {
    fetchSpy.mockResolvedValue(jsonResponse({ code: "X" }, status));
    await expect(refreshSession("old")).resolves.toEqual({ status: "unavailable" });
  });

  it("network failure or timeout → unavailable", async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(refreshSession("a")).resolves.toEqual({ status: "unavailable" });
    fetchSpy.mockRejectedValueOnce(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    await expect(refreshSession("b")).resolves.toEqual({ status: "unavailable" });
  });

  it("calls the backend with a timeout signal, the refresh cookie and the browser's User-Agent", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ data: { access_token: "x" } }, 200));
    await refreshSession("tok", new Headers({ "user-agent": "Mozilla/5.0 (Test Browser)" }));
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/auth\/refresh$/);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers.Cookie).toBe(`${REFRESH_TOKEN_COOKIE}=tok`);
    expect(init.headers["User-Agent"]).toBe("Mozilla/5.0 (Test Browser)");
  });

  it("shares one call between concurrent callers and reuses a success for a few seconds", async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({ data: { access_token: "new-access" } }, 200));
    const results = await Promise.all([refreshSession("old"), refreshSession("old"), refreshSession("old")]);
    await refreshSession("old");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.status))).toEqual(new Set(["refreshed"]));
  });

  it("does not remember anything but a success", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse({ code: "AUTH_TOKEN_ROTATION_IN_PROGRESS" }, 401));
    await refreshSession("old");
    await Promise.resolve();
    expect(sessionRefreshCacheSizeForTests()).toBe(0);
    fetchSpy.mockResolvedValueOnce(jsonResponse({ data: { access_token: "new-access" } }, 200));
    await expect(refreshSession("old")).resolves.toMatchObject({ status: "refreshed" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  describe("eviction by age", () => {
    it("drops a remembered refresh by timer once it has expired, with no further call needed", async () => {
      jest.useFakeTimers();
      fetchSpy.mockImplementation(async () => jsonResponse({ data: { access_token: "new-access" } }, 200));
      await refreshSession("tok-1");
      expect(sessionRefreshCacheSizeForTests()).toBe(1);
      jest.advanceTimersByTime(10_001);
      expect(sessionRefreshCacheSizeForTests()).toBe(0);
    });

    it("sweeps expired entries on the next call, long before the map is full", async () => {
      const now = jest.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      fetchSpy.mockImplementation(async () => jsonResponse({ data: { access_token: "new-access" } }, 200));
      await refreshSession("tok-1");
      await refreshSession("tok-2");
      expect(sessionRefreshCacheSizeForTests()).toBe(2);

      now.mockReturnValue(1_000_000 + 10_001);
      await refreshSession("tok-3");
      expect(sessionRefreshCacheSizeForTests()).toBe(1);
      now.mockRestore();
    });
  });
});
