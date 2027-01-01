import { randomUUID } from "crypto";
import { Injectable, Logger } from "@nestjs/common";
import { PUBLISHING_EXECUTE_V1_MANIFEST } from "@myev/shared";
import { PrismaService } from "@myev/worker-core";
import type { Prisma } from "../../../api/generated/prisma";
import { isExpectedIdempotencyViolation } from "../scheduler/idempotency-violation";
import { PublishingDispatchQueueService } from "./publishing-dispatch-queue.service";

/**
 * The idempotency key of the `publishing.execute.v1` BackgroundJob for one
 * attempt generation of a target. apps/api's PublishingDispatchService
 * builds the identical string for a manual dispatch — the two processes
 * cannot share code across the API/worker boundary, so keep them in step.
 * PublishingStaleTargetSweeper uses it to find a QUEUED target's job.
 */
export function publishingExecuteIdempotencyKey(targetPublicId: string, generation: number): string {
  return `publishing:target:${targetPublicId}:generation:${generation}`;
}

export interface PublishingDispatchOutcome {
  /** True only on a genuine new dispatch; false for an already-dispatched replay or an illegal/terminal target (both safe no-ops, never thrown). */
  dispatched: boolean;
}

/**
 * Module 9 Phase 9.3 — the worker-local counterpart to
 * SchedulerTickManager.dispatchOccurrence(), used by
 * PublishingDispatchProcessor (the `publishing.dispatch.v1` handler) to
 * transition a due SCHEDULED PublicationTarget to QUEUED and enqueue its
 * `publishing.execute.v1` execution job — mirroring that method's exact
 * shape (idempotency-key check, transactional row + BackgroundJob +
 * BackgroundJobHistory creation, then BullMQ dispatch) rather than
 * re-deriving it — except that a failed BullMQ add is left for
 * reconciliation instead of compensated to FAILED (see the catch below).
 *
 * Never calls a provider (Part S) — this class's only side effects are
 * the PublicationTarget transition and the new BackgroundJob it creates.
 */
@Injectable()
export class PublishingDispatchService {
  private readonly logger = new Logger(PublishingDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatchQueue: PublishingDispatchQueueService,
  ) {}

  async dispatchScheduledTarget(workspacePublicId: string, targetPublicId: string): Promise<PublishingDispatchOutcome> {
    const workspace = await this.prisma.workspace.findUnique({ where: { publicId: workspacePublicId }, select: { id: true } });
    if (!workspace) return { dispatched: false };
    const workspaceId = workspace.id;

    const target = await this.prisma.publicationTarget.findFirst({ where: { workspaceId, publicId: targetPublicId } });

    // A publication's schedule is ONE-OFF, but its cron expression
    // (minute hour day month *) has no year, so the ScheduledJob row
    // fires again on the same date every following year unless it is
    // disabled.
    //
    // Audit remediation: this used to disable the row unconditionally as
    // the first write of this handler — BEFORE the claim below. A
    // database error between the two then left a target SCHEDULED with
    // its only trigger switched off (the scheduler had already advanced
    // `nextRunAt` a year ahead as well). The row is now disabled only
    // (a) in the SAME transaction that moves the target to QUEUED, or
    // (b) when there is provably nothing left for it to fire: the target
    // is gone, or is no longer SCHEDULED.
    //
    // Only a SCHEDULED target is dispatched here. FAILED -> QUEUED is a
    // legal transition too, but that is a retry — a human's decision
    // (and subject to the reconciliation guard), never something a
    // leftover schedule may do a year later.
    if (!target || target.status !== "SCHEDULED") {
      await this.disableSchedule(this.prisma, workspaceId, targetPublicId);
      return { dispatched: false };
    }

    // Generation-N idempotency key derived from the target's own
    // retryCount (Part R) — stable across a redelivered dispatch attempt
    // for the exact same generation, distinct from the NEXT retry's key.
    const idempotencyKey = publishingExecuteIdempotencyKey(target.publicId, target.retryCount);
    const payload = { workspacePublicId, publicationTargetPublicId: target.publicId };

    let jobRow: { id: string } | null = null;
    let replay = false;
    try {
      jobRow = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.publicationTarget.updateMany({ where: { id: target.id, status: "SCHEDULED", retryCount: target.retryCount }, data: { status: "QUEUED" } });
        if (claimed.count !== 1) return null;
        await this.disableSchedule(tx, workspaceId, target.publicId);
        await tx.publishAttempt.create({
          data: { publicationTargetId: target.id, fromStatus: "SCHEDULED", toStatus: "QUEUED", detail: { trigger: "scheduled_dispatch" } as Prisma.InputJsonValue },
        });
        const created = await tx.backgroundJob.create({
          data: {
            workspaceId,
            jobType: "publishing.execute.v1",
            queueName: "PUBLISHING",
            payloadMetadata: payload as unknown as Prisma.InputJsonValue,
            maxAttempts: PUBLISHING_EXECUTE_V1_MANIFEST.defaultRetryPolicy?.maxAttempts ?? 1,
            idempotencyKey,
            correlationId: randomUUID(),
          },
        });
        await tx.backgroundJobHistory.create({ data: { backgroundJobId: created.id, toStatus: "QUEUED" } });
        return created;
      });
    } catch (error) {
      if (isExpectedIdempotencyViolation(error, workspaceId)) {
        replay = true;
      } else {
        throw error;
      }
    }

    if (replay || !jobRow) return { dispatched: replay };

    try {
      await this.dispatchQueue.add("publishing.execute.v1", jobRow.id, payload);
    } catch (dispatchError) {
      // Audit remediation: the claim above is committed — the target is
      // QUEUED and its execution job row exists. This used to mark that
      // job FAILED and rethrow, which left the target QUEUED forever
      // behind a dead job (QUEUED can be cancelled but not retried), and
      // failed this dispatch job although its real work was done.
      // Deliberately NOT compensated now: the row stays QUEUED, which is
      // exactly the state BackgroundJobReconciliationManager's
      // undelivered-QUEUED sweep re-adds to the queue (and dead-letters,
      // visibly, if it still cannot be delivered — at which point
      // PublishingStaleTargetSweeper moves the target to FAILED). The
      // handoff is complete from this handler's point of view.
      this.logger.error({ err: dispatchError, jobId: jobRow.id, publicationTargetPublicId: target.publicId }, "publishing.execute.v1 could not be added to the queue after the dispatch commit — left QUEUED for reconciliation to re-add");
    }

    return { dispatched: true };
  }

  private async disableSchedule(db: Pick<Prisma.TransactionClient, "scheduledJob">, workspaceId: string, targetPublicId: string): Promise<void> {
    await db.scheduledJob.updateMany({
      where: { workspaceId, jobType: "publishing.dispatch.v1", enabled: true, payloadMetadata: { path: ["publicationTargetPublicId"], equals: targetPublicId } },
      data: { enabled: false },
    });
  }
}
