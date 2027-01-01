const SAFE_BASE = "http://internal.invalid";

/**
 * Returns `next` only when it is a same-site path; otherwise `fallback`.
 *
 * Audit remediation: the old check (starts with "/" and not "//") let
 * through values browsers still treat as another site — "/\evil.example"
 * (a backslash is read as a slash), or a path hiding a tab/newline. The
 * value is now rejected on any backslash or control character and must
 * still resolve to the same origin when parsed the way a browser would.
 */
export function safeNextPath(next: string | null, fallback = "/workspaces"): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return fallback;
  try {
    const parsed = new URL(next, SAFE_BASE);
    if (parsed.origin !== SAFE_BASE) return fallback;
    // Dot-segments are resolved by the parser, which can itself produce a
    // protocol-relative path ("/a/..//evil.example" -> "//evil.example").
    if (parsed.pathname.startsWith("//")) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
