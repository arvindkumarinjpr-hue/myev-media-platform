import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { assertOrdinaryRetryAllowed, assertPublicationTargetTransition, PUBLISHING_DISPATCH_FAILED } from "@myev/shared";
import type { BackgroundJob, PublicationTarget } from "../../../generated/prisma";
import { BackgroundJobsService } from "../background-jobs/background-jobs.service";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { translatePublishingDomainError } from "./publishing-error-translation";
import { PUBLISHING_ERRORS } from "./publishing.errors";

interface RequestContext {
  ipAddress?: string;
}

/**
 * Module 9 Phase 9.3 — the service-level manual dispatch primitive
 * (Part H/P). No public HTTP endpoint exists yet (PUBLISH_EXECUTE will
 * gate a future user-facing "Publish now" API — a later phase); this is
 * the internal service a future controller calls directly, exercised
 * here by its own test suite in the meantime.
 *
 * `dispatchTarget()` transitions a PENDING or FAILED target to QUEUED
 * (via the shared domain guard — never a hand-rolled status check) and
 * creates its durable `publishing.execute.v1` BackgroundJob by calling
 * BackgroundJobsService.enqueue() directly, reusing its own battle-
 * tested idempotency-cache/fingerprint/replay logic rather than
 * re-implementing a simplified copy of it (the accepted trade-off
 * documented below). A double-dispatch cannot create a duplicate live
 * job for two independent reasons: (1) the second call's own
 * `assertPublicationTargetTransition(target.status, "QUEUED")` fails
 * once the first call has already moved the target to QUEUED
 * (QUEUED -> QUEUED is not a legal transition — Phase 9.1's frozen
 * table), and (2) even under a genuine race, BackgroundJob's own
 * (workspaceId, idempotencyKey) partial unique index is the final,
 * DB-enforced backstop `enqueue()` itself already relies on (Part K).
 *
 * Known limitation, matching AiJobSubmissionService.submit()'s own
 * documented trade-off exactly: the PublicationTarget transition
 * (committed here) and the BackgroundJob creation (`enqueue()`'s own,
 * separate transaction) are NOT one atomic unit — a crash between them
 * leaves a QUEUED target with no BackgroundJob. Chosen deliberately over
 * hand-rolling the BackgroundJob/BackgroundJobHistory rows inline (which
 * would achieve tighter atomicity but duplicate `enqueue()`'s own
 * meaningfully complex, already-correct idempotency/fingerprint/replay
 * logic) — reuse over duplication, consistent with this phase's own
 * "share business rules, duplicate only mechanical fetches" boundary.
 * Audit remediation: that gap is now closed from both sides — an enqueue
 * that throws moves the target QUEUED -> FAILED here, and a crash
 * between the two is caught by the worker's PublishingStaleTargetSweeper
 * (a QUEUED target with no live execution job becomes FAILED, retryable).
 */
@Injectable()
export class PublishingDispatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly backgroundJobs: BackgroundJobsService,
  ) {}

  async dispatchTarget(workspaceId: string, actorUserId: string, targetPublicId: string, context: RequestContext = {}): Promise<{ target: PublicationTarget; job: BackgroundJob }> {
    const { target, workspacePublicId } = await this.prisma.$transaction(async (tx) => {
      const target = await tx.publicationTarget.findFirst({ where: { workspaceId, publicId: targetPublicId } });
      if (!target) {
        throw new NotFoundException({ code: PUBLISHING_ERRORS.PUBLISHING_TARGET_NOT_FOUND, message: "Publication target not found." });
      }

      // Module 9 Phase 9.7 (Part Y) — checked BEFORE the ordinary
      // transition guard: a target whose last attempt had an ambiguous
      // external outcome (Facebook's non-idempotent publish call;
      // Instagram's unrecoverable-id race — see @myev/shared's
      // RECONCILIATION_REQUIRED_ERROR_CODES) must never be blindly
      // retried — only PublishingReconciliationService's own explicit
      // "confirm not published" action may clear this and re-enter this
      // exact same QUEUED transition.
      try {
        assertOrdinaryRetryAllowed(target.status, target.lastErrorCode);
      } catch (error) {
        translatePublishingDomainError(error);
      }

      try {
        assertPublicationTargetTransition(target.status, "QUEUED");
      } catch (error) {
        translatePublishingDomainError(error);
      }

      // Audit remediation: status-guarded write. Under READ COMMITTED two
      // concurrent retries could both read FAILED and both pass the guard
      // above; an unconditional update then minted two generations and
      // two execution jobs (a duplicate external post). Only the request
      // whose conditional update actually matches may proceed.
      const claimed = await tx.publicationTarget.updateMany({
        where: { id: target.id, status: target.status },
        data: { status: "QUEUED", ...(target.status === "FAILED" ? { retryCount: { increment: 1 } } : {}) },
      });
      if (claimed.count !== 1) {
        throw new ConflictException({
          code: PUBLISHING_ERRORS.PUBLISHING_TARGET_INVALID_TRANSITION,
          message: "This publication target was changed by another request. Reload and try again.",
        });
      }
      const updated = await tx.publicationTarget.findUniqueOrThrow({ where: { id: target.id } });
      await tx.publishAttempt.create({
        data: { publicationTargetId: target.id, fromStatus: target.status, toStatus: "QUEUED", detail: { trigger: "manual_dispatch" } },
      });
      await this.audit.recordWithinTransaction(tx, {
        action: "PUBLICATION_TARGET_STATUS_CHANGED",
        actorUserId,
        workspaceId,
        entityType: "publication_target",
        entityId: target.publicId,
        beforeState: { status: target.status },
        afterState: { status: "QUEUED" },
        ipAddress: context.ipAddress,
      });

      const workspace = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { publicId: true } });
      return { target: updated, workspacePublicId: workspace.publicId };
    });

    // Generation-N idempotency key derived from the target's own
    // retryCount (Part R) — a manual re-dispatch attempt against the
    // SAME generation (e.g. a client retrying an ambiguous network
    // failure) replays the original BackgroundJob via enqueue()'s own
    // idempotency-cache/DB-constraint layers rather than creating a
    // second one; a genuinely NEW retry (FAILED -> QUEUED, retryCount
    // incremented above) mints the next generation's own distinct key.
    const idempotencyKey = `publishing:target:${target.publicId}:generation:${target.retryCount}`;

    let job: BackgroundJob;
    try {
      job = await this.backgroundJobs.enqueue({
        workspaceId,
        jobType: "publishing.execute.v1",
        payload: { workspacePublicId, publicationTargetPublicId: target.publicId },
        createdByUserId: actorUserId,
        idempotencyKey,
      });
    } catch (error) {
      // Audit remediation: the target is already committed QUEUED, and
      // QUEUED can be cancelled but not retried — so a failed enqueue
      // used to strand it (enqueue() marks its own job FAILED, nothing
      // touched the target). Move it QUEUED -> FAILED so the caller's
      // error is matched by a state they can act on: the ordinary retry
      // (FAILED -> QUEUED, next generation, a fresh job) works at once.
      // Guarded on this exact generation still being QUEUED, so a worker
      // that did receive the job and claimed the target always wins. A
      // crash before this line is covered by the worker's own
      // PublishingStaleTargetSweeper (QUEUED with no live job -> FAILED).
      await this.failUndispatchedTarget(target.id, target.retryCount).catch(() => undefined);
      throw error;
    }

    return { target, job };
  }

  private async failUndispatchedTarget(targetId: string, generation: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const failed = await tx.publicationTarget.updateMany({
        where: { id: targetId, status: "QUEUED", retryCount: generation },
        data: { status: "FAILED", lastErrorCode: PUBLISHING_DISPATCH_FAILED, lastErrorMessageSafe: "This publication could not be handed to the publishing queue. It is safe to retry." },
      });
      if (failed.count !== 1) return;
      await tx.publishAttempt.create({ data: { publicationTargetId: targetId, fromStatus: "QUEUED", toStatus: "FAILED", detail: { errorCode: PUBLISHING_DISPATCH_FAILED, classification: "retryable" } } });
    });
  }

  /**
   * Cancel (Part Y): a legal-status-only transition to CANCELLED via the
   * shared domain guard (works from PENDING/SCHEDULED/QUEUED/FAILED,
   * rejected from PUBLISHED/already-CANCELLED). If a ScheduledJob exists
   * for this target (created at schedule time — see
   * PublishingPersistenceService.createPublication()'s own scheduling
   * branch), it is disabled in the same transaction so the schedule can
   * never fire a dispatch for a target that no longer wants one — full
   * history (the ScheduledJob row itself, every PublishAttempt) is
   * preserved, never deleted.
   */
  async cancelTarget(workspaceId: string, actorUserId: string, targetPublicId: string, context: RequestContext = {}): Promise<PublicationTarget> {
    return this.prisma.$transaction(async (tx) => {
      const target = await tx.publicationTarget.findFirst({ where: { workspaceId, publicId: targetPublicId } });
      if (!target) {
        throw new NotFoundException({ code: PUBLISHING_ERRORS.PUBLISHING_TARGET_NOT_FOUND, message: "Publication target not found." });
      }

      try {
        assertPublicationTargetTransition(target.status, "CANCELLED");
      } catch (error) {
        translatePublishingDomainError(error);
      }

      // Audit remediation: status-guarded, like dispatchTarget above. The
      // read and this write are separate statements, so an unconditional
      // update could cancel a target a worker had claimed in between —
      // overwriting PUBLISHING (the post then goes out under a CANCELLED
      // target) or even a just-recorded PUBLISHED. Only a cancel whose
      // target is still in the status that was validated may proceed.
      const cancelled = await tx.publicationTarget.updateMany({ where: { id: target.id, status: target.status }, data: { status: "CANCELLED", cancelledAt: new Date() } });
      if (cancelled.count !== 1) {
        throw new ConflictException({
          code: PUBLISHING_ERRORS.PUBLISHING_TARGET_INVALID_TRANSITION,
          message: "This publication target was changed by another request. Reload and try again.",
        });
      }
      const updated = await tx.publicationTarget.findUniqueOrThrow({ where: { id: target.id } });
      await tx.publishAttempt.create({ data: { publicationTargetId: target.id, fromStatus: target.status, toStatus: "CANCELLED", detail: { trigger: "manual_cancel" } } });

      await tx.scheduledJob.updateMany({
        where: { workspaceId, jobType: "publishing.dispatch.v1", enabled: true, payloadMetadata: { path: ["publicationTargetPublicId"], equals: target.publicId } },
        data: { enabled: false },
      });

      await this.audit.recordWithinTransaction(tx, {
        action: "PUBLICATION_TARGET_STATUS_CHANGED",
        actorUserId,
        workspaceId,
        entityType: "publication_target",
        entityId: target.publicId,
        beforeState: { status: target.status },
        afterState: { status: "CANCELLED" },
        ipAddress: context.ipAddress,
      });

      return updated;
    });
  }
}
