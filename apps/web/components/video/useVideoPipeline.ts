"use client";

import { videoApi } from "../../lib/api/video";
import { usePolledResource } from "../../lib/usePolledResource";
import type { VideoPipeline } from "../../lib/types";
import { isPipelineBusy } from "./videoStages";

const POLL_INTERVAL_MS = 2_500;

/**
 * Loads a Video pipeline read model and polls `GET /video/:id` ONLY while
 * a generation stage is GENERATING or a media/render job is RUNNING.
 * Polling stops the moment every stage is terminal, on unmount, on
 * navigation, and while the tab is hidden. A `GET` is a pure read on the
 * backend (Phase 7.4/7.5 projection), never a mutation, so polling is
 * safe. Completed/approved videos never poll. No WebSockets, no SSE —
 * the render job is a poll-friendly durable background job like any
 * other (checkpoint §20). Mirrors useBlogPipeline exactly.
 *
 * Audit remediation: built on lib/usePolledResource.ts (TanStack Query) —
 * a failed poll no longer ends polling (a render could sit on "Rendering"
 * forever), and a poll in flight can no longer overwrite the state a
 * mutation just returned. `retrying` is new: true while a load has failed
 * and another attempt is scheduled.
 */
export function useVideoPipeline(workspaceId: string, itemId: string) {
  const { data, error, retrying, refetch, applyResult } = usePolledResource<VideoPipeline>({
    queryKey: ["video-pipeline", workspaceId, itemId],
    load: () => videoApi.get(workspaceId, itemId),
    pollInterval: (p) => (isPipelineBusy(p) ? POLL_INTERVAL_MS : false),
  });

  /** `applyResult`: after a mutation, adopt its returned read model immediately and resume polling if work remains. */
  return { pipeline: data, error, retrying, refetch, applyResult };
}
