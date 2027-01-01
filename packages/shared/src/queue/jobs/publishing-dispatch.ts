import { IsUUID } from "class-validator";
import type { ProcessorManifest } from "../processor-manifest";

/**
 * Module 9 Phase 9.3 — the scheduled-dispatch job type. This is the
 * `ScheduledJob.jobType` a due publish-schedule occurrence dispatches
 * as (via SchedulerTickManager, unmodified) — its own processor's ONLY
 * job is to transition the target SCHEDULED -> QUEUED and enqueue a
 * separate `publishing.execute.v1` BackgroundJob; it never calls a
 * provider itself (Part S/Part I).
 */
export class PublishingDispatchV1Payload {
  @IsUUID()
  workspacePublicId!: string;

  @IsUUID()
  publicationTargetPublicId!: string;
}

export class PublishingDispatchV1Result {
  @IsUUID()
  publicationTargetPublicId!: string;
}

export const PUBLISHING_DISPATCH_V1_MANIFEST: ProcessorManifest<PublishingDispatchV1Payload, PublishingDispatchV1Result> = {
  jobType: "publishing.dispatch.v1",
  schemaVersion: 1,
  version: 1,
  queue: "PUBLISHING",
  payloadDto: PublishingDispatchV1Payload,
  resultDto: PublishingDispatchV1Result,
  idempotent: true,
  cancelable: false,
  // Audit remediation: retryable. The handler treats every illegal or
  // terminal target state as a safe no-op (it never throws for those),
  // so anything it DOES throw is a transient Postgres/Redis fault. This
  // used to be non-retryable on the assumption that "the scheduler's own
  // next tick" would recover a missed occurrence — but a one-off publish
  // schedule is a yearless cron whose next occurrence is a year away, so
  // one blip left the target SCHEDULED until the following year.
  // (PublishingStaleTargetSweeper is the backstop once these attempts
  // are exhausted.)
  supportsRetry: true,
  defaultRetryPolicy: { maxAttempts: 3, backoffBaseMs: 30_000 },
  timeout: 30_000,
  maximumRuntime: 30_000,
  owningModule: "publishing",
  description: "Scheduled publish dispatch — transitions one due PublicationTarget SCHEDULED -> QUEUED and enqueues its publishing.execute.v1 job. Never calls a provider.",
};
