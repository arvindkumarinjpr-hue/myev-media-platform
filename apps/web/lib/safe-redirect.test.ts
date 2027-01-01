import { safeNextPath } from "./safe-redirect";

describe("safeNextPath", () => {
  it("accepts a same-origin relative path", () => {
    expect(safeNextPath("/workspaces/abc/knowledge-packs")).toBe("/workspaces/abc/knowledge-packs");
  });

  it("falls back to /workspaces for null/empty", () => {
    expect(safeNextPath(null)).toBe("/workspaces");
    expect(safeNextPath("")).toBe("/workspaces");
  });

  it("rejects an absolute external URL — open-redirect protection", () => {
    expect(safeNextPath("https://evil.example")).toBe("/workspaces");
    expect(safeNextPath("http://evil.example/phish")).toBe("/workspaces");
  });

  it("rejects a protocol-relative URL", () => {
    expect(safeNextPath("//evil.example")).toBe("/workspaces");
  });

  it("rejects a path not starting with /", () => {
    expect(safeNextPath("evil.example")).toBe("/workspaces");
  });

  it("honors a custom fallback", () => {
    expect(safeNextPath(null, "/login")).toBe("/login");
  });

  it.each(["/\\evil.example", "/\\/evil.example", "/ok\tpath", "/ok\npath", "\\\\evil.example", "/%5Cevil.example/../..//evil.example"])("audit remediation: rejects or neutralises %j", (value) => {
    const result = safeNextPath(value);
    expect(result.startsWith("/")).toBe(true);
    expect(result.startsWith("//")).toBe(false);
    expect(result).not.toContain("\\");
    expect(new URL(result, "https://app.example").origin).toBe("https://app.example");
  });

  it("keeps the query string and hash of a legitimate path", () => {
    expect(safeNextPath("/workspaces/abc/blog?tab=seo#qa")).toBe("/workspaces/abc/blog?tab=seo#qa");
  });

  describe("audit remediation — paths with a query (the `next` value now carries one)", () => {
    it("keeps an OAuth return path with its token intact", () => {
      const path = "/workspaces/abc/publishing/accounts/connect/meta?discoveryToken=a.b-c_d%3D%3D&state=x%20y";
      expect(safeNextPath(path)).toBe(path);
      expect(safeNextPath("/workspaces/abc/publishing/accounts?connected=youtube")).toBe("/workspaces/abc/publishing/accounts?connected=youtube");
    });

    it("a URL inside the query does not make the path unsafe, and does not change where it goes", () => {
      const result = safeNextPath("/workspaces/abc?return=https://evil.example/&x=//evil.example");
      expect(new URL(result, "https://app.example").origin).toBe("https://app.example");
      expect(new URL(result, "https://app.example").pathname).toBe("/workspaces/abc");
    });

    it.each([
      "//evil.example?x=1",
      "/\\evil.example?x=1",
      "https://evil.example/?next=/workspaces",
      "/workspaces?x=1\n",
      "/workspaces?x=\\evil",
      "/a/..//evil.example?x=1",
      "javascript:alert(1)?x=1",
      "?x=1",
    ])("still rejects %j", (value) => {
      expect(safeNextPath(value)).toBe("/workspaces");
    });
  });
});
