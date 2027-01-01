/**
 * Audit remediation — builds the `Content-Disposition` value for a
 * download.
 *
 * The header used to be assembled as `attachment; filename="${name}"`
 * with the name inserted verbatim. A `"` in the name ended the quoted
 * string early, so the rest of the name was parsed as further header
 * parameters (e.g. a second, attacker-chosen `filename=`); a `\` started
 * an escape; and a non-ASCII name produced a header whose decoding is
 * browser-specific.
 *
 * Per RFC 6266 the value now carries both forms:
 *  - `filename="..."` — an ASCII-only fallback, with `\` and `"`
 *    backslash-escaped (RFC 7230 quoted-string), control characters
 *    (including CR/LF) removed and any other non-ASCII character
 *    replaced by `_`;
 *  - `filename*=UTF-8''...` — the exact name, percent-encoded per
 *    RFC 5987, which current browsers prefer when present.
 */
export function buildAttachmentContentDisposition(filename: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const withoutControls = filename.replace(/[\u0000-\u001f\u007f]/g, "");
  const asciiFallback = withoutControls.replace(/[^\u0020-\u007e]/g, "_").replace(/(["\\])/g, "\\$1");
  // encodeURIComponent leaves ' ( ) * unescaped; none is an RFC 5987 attr-char.
  const extended = encodeURIComponent(withoutControls).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${extended}`;
}
