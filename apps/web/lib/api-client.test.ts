import { apiClient } from "./api-client";
import { ApiError } from "./errors";
import { mockResponse } from "./test-mock-response";

/**
 * jsdom will not let `window.location` be replaced or its href setter be
 * spied on, and assigning to it only logs "not implemented: navigation".
 * That log carries the destination, which is all these tests need.
 */
function captureNavigation(): { urls: () => string[]; restore: () => void } {
  const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  return {
    urls: () => spy.mock.calls.map((call) => String((call[0] as { message?: string })?.message ?? call[0])).filter((m) => m.includes("navigation")),
    restore: () => spy.mockRestore(),
  };
}

describe("apiClient", () => {
  let fetchSpy: jest.Mock;
  let navigation: ReturnType<typeof captureNavigation>;

  beforeEach(() => {
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    navigation = captureNavigation();
  });
  afterEach(() => navigation.restore());

  it("returns the data of a successful call", async () => {
    fetchSpy.mockResolvedValue(mockResponse({ data: { id: 1 } }));
    await expect(apiClient.get("workspaces")).resolves.toEqual({ id: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("every write with a body declares application/json (the proxy's CSRF gate requires it)", async () => {
    fetchSpy.mockResolvedValue(mockResponse({ data: {} }));
    await apiClient.post("a", { x: 1 });
    await apiClient.put("a", { x: 1 });
    await apiClient.patch("a", { x: 1 });
    for (const call of fetchSpy.mock.calls) expect(call[1].headers["Content-Type"]).toBe("application/json");
    // Bodyless writes send no body and so need no content type.
    await apiClient.post("a");
    await apiClient.delete("a");
    expect(fetchSpy.mock.calls[3][1].body).toBeUndefined();
    expect(fetchSpy.mock.calls[4][1].body).toBeUndefined();
  });

  describe("audit remediation — a refresh that lost a race is retried once", () => {
    it("retries after a short delay and succeeds, without navigating away", async () => {
      fetchSpy
        .mockResolvedValueOnce(mockResponse({ code: "AUTH_REFRESH_IN_PROGRESS", message: "renewing" }, 401))
        .mockResolvedValueOnce(mockResponse({ data: { ok: true } }));

      const started = Date.now();
      await expect(apiClient.post("workspaces/w/blog", { title: "t" })).resolves.toEqual({ ok: true });

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      // The retry is the same request.
      expect(fetchSpy.mock.calls[1]).toEqual(fetchSpy.mock.calls[0]);
      expect(navigation.urls()).toEqual([]);
    });

    it("retries only once: a second 401 is treated as signed out", async () => {
      fetchSpy.mockResolvedValue(mockResponse({ code: "AUTH_REFRESH_IN_PROGRESS", message: "renewing" }, 401));

      await expect(apiClient.get("workspaces")).rejects.toBeInstanceOf(ApiError);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(navigation.urls()).toHaveLength(1);
    });

    it("does not retry an ordinary 401", async () => {
      fetchSpy.mockResolvedValue(mockResponse({ code: "AUTH_TOKEN_INVALID", message: "no" }, 401));
      await expect(apiClient.get("workspaces")).rejects.toMatchObject({ status: 401, code: "AUTH_TOKEN_INVALID" });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(navigation.urls()).toHaveLength(1);
    });
  });

  it("does not navigate or retry on other errors", async () => {
    fetchSpy.mockResolvedValue(mockResponse({ code: "FORBIDDEN", message: "no" }, 403));
    await expect(apiClient.get("workspaces")).rejects.toMatchObject({ status: 403 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(navigation.urls()).toEqual([]);
  });
});
