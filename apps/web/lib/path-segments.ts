const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * True when `segment` may be placed verbatim into a backend URL path.
 *
 * An allow-list, not just a "no `..`" check. A decoded segment containing
 * "/", "\\", "?", "#", "%", "." alone, or any character outside the
 * unreserved set could otherwise re-shape the forwarded URL (e.g. an
 * encoded slash walking it outside the intended route). Every real
 * backend route segment is a word or a UUID.
 *
 * Shared by the browser proxy (app/api/backend) and Server Components
 * (lib/server-api) so the two can never apply different rules: both send
 * the user's bearer token to whatever path these segments spell.
 */
export function isSafePathSegment(segment: string): boolean {
  return SAFE_PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..";
}

export function areSafePathSegments(segments: string[]): boolean {
  return segments.length > 0 && segments.every(isSafePathSegment);
}
