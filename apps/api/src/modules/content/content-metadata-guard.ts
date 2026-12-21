import { BadRequestException } from "@nestjs/common";

/**
 * Top-level `ContentItem.metadata` keys that are owned by a pipeline or
 * lifecycle service and are trusted by quality gates / publishing:
 *
 *  - `blogPipeline`  — Module 6 Blog pipeline state (brief/outline/draft/
 *    SEO/QA/scoring). `unmetReviewGates()` trusts it verbatim.
 *  - `videoPipeline` — Module 7 Video pipeline state. Its mere presence is
 *    also what seals the generic submit-for-review route for a video.
 *
 * A client may never write (or delete) either through the generic
 * `PATCH /content-items/:id` route — otherwise an edit-only user could
 * forge "approved/passed" state, or strip the bag to unseal the item.
 */
export const PIPELINE_OWNED_METADATA_KEYS = ["blogPipeline", "videoPipeline"] as const;

/**
 * `publishing` is the generic pass-through bag Module 9 reads at publish
 * time (description/tags/privacy/caption). For a SOCIAL_POST the bag's
 * `caption` is materialized from the APPROVED version at approval time
 * (Module 10 Phase 10.4), so the whole key is service-owned for that
 * type. For BLOG/VIDEO it stays client-editable, but — like every other
 * generic edit — only while the item is still DRAFT/IN_PROGRESS.
 */
export const SOCIAL_OWNED_METADATA_KEYS = ["publishing"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function reservedMetadataKeysFor(contentType: string): readonly string[] {
  return contentType === "SOCIAL_POST" ? [...PIPELINE_OWNED_METADATA_KEYS, ...SOCIAL_OWNED_METADATA_KEYS] : PIPELINE_OWNED_METADATA_KEYS;
}

/** Throws 400 CONTENT_ITEM_METADATA_KEY_RESERVED when a client patch names a service-owned key. */
export function assertClientMetadataPatchAllowed(contentType: string, patch: Record<string, unknown>): void {
  const reserved = reservedMetadataKeysFor(contentType);
  const offending = Object.keys(patch).filter((key) => reserved.includes(key));
  if (offending.length > 0) {
    throw new BadRequestException({
      code: "CONTENT_ITEM_METADATA_KEY_RESERVED",
      message: `Metadata key(s) ${offending.join(", ")} are managed by the content pipeline and cannot be set through this route.`,
    });
  }
}

/**
 * Shallow top-level merge of a client patch over the stored metadata —
 * never a wholesale replace, so service-owned keys the patch does not
 * (and may not) mention always survive. A `null` value removes that key.
 */
export function mergeClientMetadata(existing: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/** True when `metadata` carries a real (object) pipeline bag under `key`. */
export function hasPipelineBag(metadata: unknown, key: (typeof PIPELINE_OWNED_METADATA_KEYS)[number]): boolean {
  if (!isPlainObject(metadata)) return false;
  return isPlainObject(metadata[key]);
}
