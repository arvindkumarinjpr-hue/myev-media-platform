import { buildAttachmentContentDisposition } from "./content-disposition.util";

describe("buildAttachmentContentDisposition (audit remediation)", () => {
  it("passes a plain ASCII name through in both forms", () => {
    expect(buildAttachmentContentDisposition("report-2027.pdf")).toBe(`attachment; filename="report-2027.pdf"; filename*=UTF-8''report-2027.pdf`);
  });

  it("escapes a double quote so it cannot end the quoted string and inject a parameter", () => {
    const header = buildAttachmentContentDisposition(`a".html"; filename="evil.exe`);
    expect(header).toBe(`attachment; filename="a\\".html\\"; filename=\\"evil.exe"; filename*=UTF-8''a%22.html%22%3B%20filename%3D%22evil.exe`);
    // Exactly one unescaped opening and one unescaped closing quote remain.
    expect(header.split(`"; filename*=`)[0].replace(/\\"/g, "").match(/"/g)).toHaveLength(1);
  });

  it("escapes a backslash", () => {
    expect(buildAttachmentContentDisposition("a\\b.txt")).toContain(`filename="a\\\\b.txt"`);
  });

  it("removes CR/LF and other control characters (no header splitting)", () => {
    const header = buildAttachmentContentDisposition("a\r\nSet-Cookie: x=1\u0000.txt");
    for (const forbidden of ["\r", "\n", "\u0000"]) expect(header.includes(forbidden)).toBe(false);
    expect(header).toContain(`filename="aSet-Cookie: x=1.txt"`);
  });

  it("gives a non-ASCII name an ASCII fallback plus the exact UTF-8 form", () => {
    expect(buildAttachmentContentDisposition("रिपोर्ट é.pdf")).toBe(`attachment; filename="_______ _.pdf"; filename*=UTF-8''${encodeURIComponent("रिपोर्ट é.pdf")}`);
  });

  it("percent-encodes the characters encodeURIComponent leaves alone but RFC 5987 does not allow", () => {
    expect(buildAttachmentContentDisposition("it's (1)*.txt")).toContain(`filename*=UTF-8''it%27s%20%281%29%2A.txt`);
  });
});
