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
});
