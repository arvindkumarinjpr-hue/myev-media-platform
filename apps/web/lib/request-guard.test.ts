/**
 * @jest-environment node
 */
import { guardStateChangingRequest, isSameOriginRequest, MAX_JSON_BODY_BYTES, parseJsonObject } from "./request-guard";

function req(url: string, headers: Record<string, string> = {}, body?: string): Request {
  return new Request(url, { method: "POST", headers, body });
}

describe("isSameOriginRequest", () => {
  const original = process.env.WEB_PUBLIC_ORIGIN;
  afterEach(() => {
    if (original === undefined) delete process.env.WEB_PUBLIC_ORIGIN;
    else process.env.WEB_PUBLIC_ORIGIN = original;
  });

  it("accepts an Origin equal to the request URL's own origin", () => {
    expect(isSameOriginRequest(req("http://localhost:3400/api/auth/login", { origin: "http://localhost:3400" }))).toBe(true);
  });

  it("falls back to Referer when Origin is absent", () => {
    expect(isSameOriginRequest(req("http://localhost:3400/api/x", { referer: "http://localhost:3400/workspaces/a?b=1" }))).toBe(true);
    expect(isSameOriginRequest(req("http://localhost:3400/api/x", { referer: "https://evil.example/localhost:3400" }))).toBe(false);
  });

  it("rejects when neither Origin nor Referer is present", () => {
    expect(isSameOriginRequest(req("http://localhost:3400/api/x"))).toBe(false);
  });

  it.each(["https://evil.example", "null", "not a url", "http://localhost:3400.evil.example", "http://localhost:3401", "javascript:alert(1)"])("rejects Origin %j", (origin) => {
    expect(isSameOriginRequest(req("http://localhost:3400/api/x", { origin }))).toBe(false);
  });

  it("does not let a present-but-foreign Origin be rescued by a same-site Referer", () => {
    expect(isSameOriginRequest(req("http://localhost:3400/api/x", { origin: "https://evil.example", referer: "http://localhost:3400/" }))).toBe(false);
  });

  describe("behind a reverse proxy", () => {
    // What this server sees: plain http on an internal address.
    const internal = "http://127.0.0.1:3007/api/auth/login";

    it("accepts the public origin via the forwarded Host header", () => {
      expect(isSameOriginRequest(req(internal, { host: "app.example.com", "x-forwarded-proto": "https", origin: "https://app.example.com" }))).toBe(true);
    });

    it("accepts the public origin via X-Forwarded-Host when Host was rewritten", () => {
      expect(isSameOriginRequest(req(internal, { host: "127.0.0.1:3007", "x-forwarded-host": "app.example.com", "x-forwarded-proto": "https", origin: "https://app.example.com" }))).toBe(true);
    });

    it("works without X-Forwarded-Proto (scheme is only compared when the proxy states it)", () => {
      expect(isSameOriginRequest(req(internal, { host: "app.example.com", origin: "https://app.example.com" }))).toBe(true);
    });

    it("rejects a scheme downgrade when the proxy states https", () => {
      expect(isSameOriginRequest(req(internal, { host: "app.example.com", "x-forwarded-proto": "https", origin: "http://app.example.com" }))).toBe(false);
    });

    it("still rejects another site", () => {
      expect(isSameOriginRequest(req(internal, { host: "app.example.com", "x-forwarded-host": "app.example.com", "x-forwarded-proto": "https", origin: "https://evil.example" }))).toBe(false);
    });

    it("uses only the first value of a multi-valued forwarded header", () => {
      expect(isSameOriginRequest(req(internal, { host: "127.0.0.1:3007", "x-forwarded-host": "app.example.com, inner.proxy", "x-forwarded-proto": "https, http", origin: "https://app.example.com" }))).toBe(true);
    });

    it("WEB_PUBLIC_ORIGIN covers a proxy that forwards neither Host nor X-Forwarded-Host", () => {
      const headers = { host: "127.0.0.1:3007", origin: "https://app.example.com" };
      expect(isSameOriginRequest(req(internal, headers))).toBe(false);
      process.env.WEB_PUBLIC_ORIGIN = "https://other.example, https://app.example.com";
      expect(isSameOriginRequest(req(internal, headers))).toBe(true);
      expect(isSameOriginRequest(req(internal, { host: "127.0.0.1:3007", origin: "https://evil.example" }))).toBe(false);
    });
  });
});

describe("guardStateChangingRequest", () => {
  const url = "http://localhost:3400/api/auth/login";
  const ok = { origin: "http://localhost:3400", "content-type": "application/json" };

  it("returns the body text of a same-origin JSON request", async () => {
    const result = await guardStateChangingRequest(req(url, ok, '{"a":1}'));
    expect(result).toEqual({ ok: true, body: '{"a":1}' });
  });

  it("accepts application/json with a charset parameter, case-insensitively", async () => {
    const result = await guardStateChangingRequest(req(url, { origin: "http://localhost:3400", "content-type": "Application/JSON; charset=utf-8" }, "{}"));
    expect(result.ok).toBe(true);
  });

  it("accepts a bodyless request with no Content-Type (logout, approve, delete)", async () => {
    const result = await guardStateChangingRequest(req(url, { origin: "http://localhost:3400" }));
    expect(result).toEqual({ ok: true, body: undefined });
  });

  it("403 CSRF_ORIGIN_MISMATCH for a cross-site request, with a { code, message } body", async () => {
    const result = await guardStateChangingRequest(req(url, { origin: "https://evil.example", "content-type": "application/json" }, "{}"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(403);
    expect(await result.response.json()).toEqual({ code: "CSRF_ORIGIN_MISMATCH", message: expect.any(String) });
  });

  it.each([undefined, "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "application/jsonp", "text/json"])("403 CSRF_CONTENT_TYPE for a body sent as %j", async (contentType) => {
    const headers: Record<string, string> = { origin: "http://localhost:3400" };
    if (contentType) headers["content-type"] = contentType;
    const request = new Request(url, { method: "POST", headers, body: new TextEncoder().encode('{"a":1}') });
    const result = await guardStateChangingRequest(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(403);
    expect((await result.response.json()).code).toBe("CSRF_CONTENT_TYPE");
  });

  it("413 on a declared Content-Length over the limit, before the body is read", async () => {
    const request = req(url, { ...ok, "content-length": String(MAX_JSON_BODY_BYTES + 1) }, "{}");
    const result = await guardStateChangingRequest(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(413);
    expect(request.bodyUsed).toBe(false);
  });

  it("413 when the stream itself runs past the limit (Content-Length absent or wrong)", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        // Far more than the limit if the reader never stops.
        if (sent > 1000) controller.close();
      },
    });
    const request = new Request(url, { method: "POST", headers: ok, body: stream, duplex: "half" } as RequestInit);
    const result = await guardStateChangingRequest(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(413);
    // Stopped reading soon after the limit, not at the end of the stream.
    expect(sent).toBeLessThan(40);
  });

  it("accepts a body exactly at the limit", async () => {
    const result = await guardStateChangingRequest(req(url, ok, "x".repeat(MAX_JSON_BODY_BYTES)));
    expect(result.ok).toBe(true);
  });

  it("honours a custom limit", async () => {
    const result = await guardStateChangingRequest(req(url, ok, "x".repeat(11)), 10);
    expect(result.ok).toBe(false);
  });
});

describe("parseJsonObject", () => {
  it("returns objects only", () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject("[1]")).toBeNull();
    expect(parseJsonObject('"x"')).toBeNull();
    expect(parseJsonObject("null")).toBeNull();
    expect(parseJsonObject("{oops")).toBeNull();
    expect(parseJsonObject(undefined)).toBeNull();
  });
});
