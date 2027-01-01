/**
 * @jest-environment node
 */
import { clientContextHeaders, clientIpHeaders } from "./client-ip";

describe("clientIpHeaders", () => {
  const original = process.env.WEB_TRUST_FORWARDED_FOR;
  afterEach(() => {
    if (original === undefined) delete process.env.WEB_TRUST_FORWARDED_FOR;
    else process.env.WEB_TRUST_FORWARDED_FOR = original;
  });

  it("forwards nothing unless the proxy is declared trusted", () => {
    delete process.env.WEB_TRUST_FORWARDED_FOR;
    expect(clientIpHeaders(new Headers({ "x-forwarded-for": "203.0.113.7" }))).toEqual({});
  });

  it("uses the rightmost X-Forwarded-For entry when trusted", () => {
    process.env.WEB_TRUST_FORWARDED_FOR = "true";
    expect(clientIpHeaders(new Headers({ "x-forwarded-for": "10.9.9.9, 203.0.113.7" }))).toEqual({ "X-Forwarded-For": "203.0.113.7" });
  });

  it("audit remediation: never falls back to X-Real-IP (client-controlled when the proxy sets neither)", () => {
    process.env.WEB_TRUST_FORWARDED_FOR = "true";
    expect(clientIpHeaders(new Headers({ "x-real-ip": "203.0.113.7" }))).toEqual({});
  });

  it("drops a value that is not an address", () => {
    process.env.WEB_TRUST_FORWARDED_FOR = "true";
    expect(clientIpHeaders(new Headers({ "x-forwarded-for": "1.2.3.4 <script>" }))).toEqual({});
  });
});

describe("clientContextHeaders", () => {
  it("passes on the browser's User-Agent", () => {
    expect(clientContextHeaders(new Headers({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64)" }))).toEqual({ "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" });
  });

  it("omits the header when there is none", () => {
    expect(clientContextHeaders(new Headers())).toEqual({});
  });

  it("caps the length and strips anything that is not printable ASCII", () => {
    const result = clientContextHeaders(new Headers({ "user-agent": `A\u00e9B${"x".repeat(2000)}` }));
    expect(result["User-Agent"].startsWith("ABx")).toBe(true);
    expect(result["User-Agent"]).toHaveLength(512);
  });
});
