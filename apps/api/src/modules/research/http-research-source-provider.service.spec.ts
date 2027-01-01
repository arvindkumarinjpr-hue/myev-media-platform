import { HttpResearchSourceProvider, type ResearchHeadTransport } from "./http-research-source-provider.service";

function providerWith(transport: ResearchHeadTransport): HttpResearchSourceProvider {
  const provider = new HttpResearchSourceProvider();
  (provider as unknown as { transport: ResearchHeadTransport }).transport = transport;
  return provider;
}

describe("HttpResearchSourceProvider", () => {
  it("marks a source reachable on a successful response", async () => {
    const provider = providerWith(jest.fn().mockResolvedValue(200));
    const result = await provider.checkReachable([{ url: "https://example.gov", sourceType: "GOVERNMENT" }]);
    expect(result).toEqual([{ url: "https://example.gov", sourceType: "GOVERNMENT", reachable: true }]);
  });

  it("still marks reachable when the server returns 404/405 (the server itself answered)", async () => {
    const provider = providerWith(jest.fn().mockResolvedValue(405));
    const result = await provider.checkReachable([{ url: "https://example.gov", sourceType: "GOVERNMENT" }]);
    expect(result[0]?.reachable).toBe(true);
  });

  it("treats a redirect as an answer and never follows it", async () => {
    const transport = jest.fn().mockResolvedValue(302);
    const provider = providerWith(transport);
    const result = await provider.checkReachable([{ url: "https://example.gov/a", sourceType: "GOVERNMENT" }]);
    expect(result[0]?.reachable).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("marks unreachable on a 5xx server error", async () => {
    const provider = providerWith(jest.fn().mockResolvedValue(503));
    const result = await provider.checkReachable([{ url: "https://example.gov", sourceType: "GOVERNMENT" }]);
    expect(result[0]?.reachable).toBe(false);
  });

  it("marks unreachable on a network error — never throws, per FR-RES-002's own 'not a hard failure' error condition", async () => {
    const provider = providerWith(jest.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND")));
    const result = await provider.checkReachable([{ url: "https://unreachable.example", sourceType: "NEWS" }]);
    expect(result[0]?.reachable).toBe(false);
  });

  it("checks every source independently, one failure does not affect another's result", async () => {
    const provider = providerWith(jest.fn().mockImplementation((url: URL) => (url.hostname.includes("good") ? Promise.resolve(200) : Promise.reject(new Error("network error")))));
    const result = await provider.checkReachable([
      { url: "https://good.example", sourceType: "NEWS" },
      { url: "https://bad.example", sourceType: "NEWS" },
    ]);
    expect(result.find((r) => r.url === "https://good.example")?.reachable).toBe(true);
    expect(result.find((r) => r.url === "https://bad.example")?.reachable).toBe(false);
  });

  it.each([
    "http://example.gov/plain-http",
    "https://127.0.0.1/admin",
    "https://localhost:5432/",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/internal",
    "https://192.168.1.1/",
    "https://[::1]/",
    "https://user:pass@example.gov/",
    "file:///etc/passwd",
    "not a url",
  ])("audit remediation (SSRF): never sends a request for %s", async (url) => {
    const transport = jest.fn().mockResolvedValue(200);
    const provider = providerWith(transport);
    const result = await provider.checkReachable([{ url, sourceType: "NEWS" }]);
    expect(result[0]?.reachable).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });

  it("the real (DNS-pinned) transport reports a hostname that does not resolve as unreachable, without throwing", async () => {
    const provider = new HttpResearchSourceProvider();
    const result = await provider.checkReachable([{ url: "https://ssrf-probe.invalid/", sourceType: "NEWS" }]);
    expect(result[0]?.reachable).toBe(false);
  });
});
