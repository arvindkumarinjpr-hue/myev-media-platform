/**
 * Audit remediation — the two-phase "claim, then submit, then link" flow
 * in VideoMediaService / VideoRenderService writes a placeholder job id
 * between the claim transaction and the link transaction. The placeholder
 * used to be the bare string "pending" with no age: if the process died
 * (or the link transaction failed) between the two, the stage stayed
 * "already running" forever, with no job that could ever finish it.
 *
 * The placeholder now carries its creation time. A marker older than
 * PENDING_MARKER_STALE_AFTER_MS — far longer than a submit ever takes —
 * is treated as an abandoned claim and released by the reconcile step. A
 * legacy bare "pending" (written before this change) has no timestamp
 * and is treated as stale.
 */
const PENDING_MARKER_PREFIX = "pending";
export const PENDING_MARKER_STALE_AFTER_MS = 120_000;
export const PENDING_MARKER_ABANDONED_REASON = "The job could not be started. Please try again.";

export function newPendingMarker(now: number = Date.now()): string {
  return `${PENDING_MARKER_PREFIX}:${now}`;
}

export function isPendingMarker(value: string | null | undefined): boolean {
  return value === PENDING_MARKER_PREFIX || (typeof value === "string" && value.startsWith(`${PENDING_MARKER_PREFIX}:`));
}

export function isStalePendingMarker(value: string | null | undefined, now: number = Date.now()): boolean {
  if (!isPendingMarker(value)) return false;
  const createdAt = Number((value as string).slice(PENDING_MARKER_PREFIX.length + 1));
  if ((value as string) === PENDING_MARKER_PREFIX || !Number.isFinite(createdAt)) return true;
  return now - createdAt > PENDING_MARKER_STALE_AFTER_MS;
}
