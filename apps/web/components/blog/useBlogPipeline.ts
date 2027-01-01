"use client";

import { blogApi } from "../../lib/api/blog";
import { usePolledResource } from "../../lib/usePolledResource";
import type { BlogPipeline } from "../../lib/types";

const POLL_INTERVAL_MS = 2_500;

/** True while at least one AI-backed generation stage is still QUEUED/RUNNING. */
export function isPipelineBusy(p: BlogPipeline): boolean {
  return [p.brief, p.outline, p.draft, p.seo].some((s) => s.status === "GENERATING");
}

/**
 * Loads a Blog pipeline read model and polls ONLY while a generation
 * stage is running. Polling stops the moment every stage is terminal, on
 * unmount, on navigation, and while the tab is hidden. A `GET` is a read
 * on the backend (Phase 6.3 projection) — never a mutation — so polling
 * is safe. Completed articles never poll.
 *
 * Audit remediation: built on lib/usePolledResource.ts (TanStack Query).
 * The hand-rolled timer this replaces stopped for good after one failed
 * poll — the article sat on "Generating…" until reload — and let a poll
 * that was already in flight overwrite the newer state a mutation had
 * just returned. `retrying` is new: true while a load has failed and
 * another attempt is scheduled.
 */
export function useBlogPipeline(workspaceId: string, itemId: string) {
  const { data, error, retrying, refetch, applyResult } = usePolledResource<BlogPipeline>({
    queryKey: ["blog-pipeline", workspaceId, itemId],
    load: () => blogApi.get(workspaceId, itemId),
    pollInterval: (p) => (isPipelineBusy(p) ? POLL_INTERVAL_MS : false),
  });

  /** `applyResult`: after a mutation, adopt its returned read model and resume polling if needed. */
  return { pipeline: data, error, retrying, refetch, applyResult };
}
