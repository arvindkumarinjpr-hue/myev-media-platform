import { ArrayMinSize, IsArray, IsISO8601, IsOptional, IsUUID, Matches } from "class-validator";

/**
 * Module 9 Phase 9.7 (Part N/P/Q) — the operator-facing "create a
 * publication" request body. Thin: `channelAccountPublicIds` (one or
 * more) + optional `scheduledFor` map directly onto
 * `PublishingPersistenceService.createPublication()`'s own existing
 * input shape (Phase 9.1) — this DTO adds no new fields that service
 * doesn't already accept, and no channel-specific options are collected
 * here (Part P: only truthful, provider-supported options — none of the
 * four connectors expose a publish-time option this DTO would need to
 * carry beyond what ContentItem.metadata.publishing already supplies via
 * the existing readiness/metadata pipeline).
 */
export class CreatePublicationDto {
  @IsUUID()
  contentItemPublicId!: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsUUID(undefined, { each: true })
  channelAccountPublicIds!: string[];

  /** ISO 8601 — absent means "publish now" (Part Q: platform scheduler remains authoritative; no ambiguous browser-local time is ever accepted, this is always parsed/stored as an absolute UTC instant). */
  @IsOptional()
  @IsISO8601()
  // Audit remediation: @IsISO8601 alone also accepts a date-time with NO
  // offset ("2027-03-01T09:00:00") and a bare date, which `new Date()`
  // then reads as the API server's local time / UTC midnight — not the
  // instant the user meant, and different per deployment timezone. The
  // comment above promises an absolute instant, so require one.
  @Matches(/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/, {
    message: "scheduledFor must be an ISO 8601 date-time with an explicit UTC offset, e.g. 2027-03-01T09:00:00Z or 2027-03-01T14:30:00+05:30.",
  })
  scheduledFor?: string;
}
