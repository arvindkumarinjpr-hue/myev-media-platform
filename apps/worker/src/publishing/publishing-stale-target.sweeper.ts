import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PUBLISHING_DISPATCH_LOST } from "@myev/shared";
import { PrismaService } from "@myev/worker-core";
import type { WorkerConfig } from "../config/configuration";
import { publishingExecuteIdempotencyKey, PublishingDispatchService } from "./publishing-dispatch.service";
import { PUBLISHING_EXECUTION_STALE_AFTER_MS, PublishingExecutionService } from "./publishing-execution.service";

const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH_SIZE = 50;
const QUEUED_SWEEP_BATCH_SIZE = 200;
/**
 * How far past Publication.scheduledFor a target may still be SCHEDULED
 * before the sweeper dispatches it itself. Comfortably longer than a
 * healthy scheduler tick plus the dispatch job, so the normal path
 * always gets to run first.
 */
export const PUBLISHING_SCHEDULE_OVERDUE_AFTER_MS = 300_000;
/** How long a target may sit QUEUED with no live execution job before it is failed visibly. Only has to outlast the commit -> enqueue window. */
export const PUBLISHING_QUEUED_UNDISPATCHED_AFTER_MS = 300_000;

/**
 * Audit remediation — the periodic half of stuck-PUBLISHING recovery
 * (`PublishingExecutionService.execute()` owns the on-redelivery half).
 *
 * A PublicationTarget whose execution died without a terminal write (a
 * worker crash/redeploy mid-publish whose BullMQ job then ran out of
 * attempts, or was never redelivered) would otherwise stay PUBLISHING
 * forever: neither cancel nor retry is legal from PUBLISHING, and the
 * live-target unique index blocks a replacement publication. This sweeper
 * moves such a target to FAILED with a curated, retryable error, after
 * which the existing manual-retry path (FAILED -> QUEUED) works again.
 *
 * It never calls a provider. Only runs in a process that actually
 * consumes the PUBLISHING queue. Multi-instance safe: every write is a
 * status-guarded `updateMany`.
 *
 * Audit remediation — two more recoveries share this sweep, so that a
 * target whose time has come is always either dispatched or visibly
 * FAILED and retryable, never silently waiting:
 *  - SCHEDULED past its scheduled time (the one-off schedule occurrence
 *    was missed) -> dispatched, via the same guarded dispatch the
 *    schedule itself runs. See `dispatchOverdueScheduled`.
 *  - QUEUED with no live execution job -> FAILED. See
 *    `failUndispatchedQueued`.
 */
@Injectable()
export class PublishingStaleTargetSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly execution: PublishingExecutionService,
    private readonly dispatch: PublishingDispatchService,
    private readonly config: ConfigService<WorkerConfig, true>,
    @InjectPinoLogger(PublishingStaleTargetSweeper.name) private readonly logger: PinoLogger,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get("queues", { infer: true }).includes("PUBLISHING")) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Public for tests; returns how many targets were moved to FAILED (stale PUBLISHING recoveries plus undispatched QUEUED targets). */
  async sweep(now: Date = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      // Each recovery is independent — one failing (a query error, a
      // queue blip) must not stop the others from running this pass.
      const recovered = await this.guarded("stale PUBLISHING", () => this.recoverStalePublishing(now));
      await this.guarded("overdue SCHEDULED", () => this.dispatchOverdueScheduled(now));
      const failedQueued = await this.guarded("undispatched QUEUED", () => this.failUndispatchedQueued(now));
      return recovered + failedQueued;
    } finally {
      this.running = false;
    }
  }

  private async guarded(what: string, run: () => Promise<number>): Promise<number> {
    try {
      return await run();
    } catch (err) {
      this.logger.error({ err }, `publishing target sweep failed (${what})`);
      return 0;
    }
  }

  private async recoverStalePublishing(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - PUBLISHING_EXECUTION_STALE_AFTER_MS);
    const candidates = await this.prisma.publicationTarget.findMany({
      where: { status: "PUBLISHING", updatedAt: { lt: cutoff }, attempts: { none: { occurredAt: { gt: cutoff } } } },
      select: { id: true, publicId: true },
      orderBy: { updatedAt: "asc" },
      take: SWEEP_BATCH_SIZE,
    });
    let recovered = 0;
    for (const candidate of candidates) {
      const outcome = await this.execution.recoverInterruptedExecution(candidate.id, now);
      if (outcome === "recovered") {
        recovered += 1;
        this.logger.warn({ publicationTargetPublicId: candidate.publicId }, "stale PUBLISHING target recovered to FAILED (execution was interrupted)");
      }
    }
    return recovered;
  }

  /**
   * Audit remediation — the missed-occurrence backstop for one-off
   * scheduled publishes.
   *
   * A scheduled publish fires through a yearless cron ScheduledJob whose
   * `nextRunAt` the scheduler advances (to the same minute NEXT YEAR) in
   * its claim transaction, before the dispatch job exists. A crash after
   * that claim, a failed queue add, or a dispatch job that ran out of
   * attempts therefore leaves the target SCHEDULED with nothing due to
   * fire for a year — and then it would publish, a year late.
   *
   * The target's own Publication.scheduledFor is the authority for "this
   * should have gone out", independent of what happened to the schedule
   * row. Anything still SCHEDULED well past it is handed to the very
   * same `dispatchScheduledTarget` the schedule would have run: it is a
   * guarded, idempotent SCHEDULED -> QUEUED claim, so racing a late
   * scheduler tick or a second worker is harmless (the loser no-ops).
   * A failure is logged and retried on the next pass; it is never
   * dropped.
   */
  private async dispatchOverdueScheduled(now: Date): Promise<number> {
    const overdue = await this.prisma.publicationTarget.findMany({
      where: { status: "SCHEDULED", publication: { scheduledFor: { lt: new Date(now.getTime() - PUBLISHING_SCHEDULE_OVERDUE_AFTER_MS) } } },
      select: { publicId: true, workspace: { select: { publicId: true } } },
      orderBy: { updatedAt: "asc" },
      take: SWEEP_BATCH_SIZE,
    });
    let dispatched = 0;
    for (const target of overdue) {
      try {
        const outcome = await this.dispatch.dispatchScheduledTarget(target.workspace.publicId, target.publicId);
        if (outcome.dispatched) {
          dispatched += 1;
          this.logger.warn({ publicationTargetPublicId: target.publicId }, "overdue SCHEDULED target dispatched by the sweeper (its schedule occurrence was missed)");
        }
      } catch (err) {
        this.logger.error({ err, publicationTargetPublicId: target.publicId }, "dispatching an overdue SCHEDULED target failed — will retry on the next sweep");
      }
    }
    return dispatched;
  }

  /**
   * Audit remediation — a target is moved to QUEUED in one transaction
   * and its `publishing.execute.v1` job is created/enqueued separately
   * (the API's manual dispatch) or can die before ever claiming the
   * target (dead-lettered for an invalid payload, a lost queue delivery
   * the reconciler gave up on). QUEUED can be cancelled but not retried,
   * so such a target waited forever.
   *
   * A QUEUED target is healthy exactly while the execution job of its
   * CURRENT generation is QUEUED or RUNNING (that includes a job waiting
   * in a backed-up queue or in a retry backoff — however long). When the
   * target has been QUEUED past the grace period and no such job exists,
   * nothing will ever pick it up: it becomes FAILED with a curated,
   * retryable code, and the ordinary retry (FAILED -> QUEUED, a new
   * generation and a new job) works again. No provider call has happened
   * for this generation, so "safe to retry" is true.
   */
  private async failUndispatchedQueued(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - PUBLISHING_QUEUED_UNDISPATCHED_AFTER_MS);
    const candidates = await this.prisma.publicationTarget.findMany({
      where: { status: "QUEUED", updatedAt: { lt: cutoff } },
      select: { id: true, publicId: true, workspaceId: true, retryCount: true },
      orderBy: { updatedAt: "asc" },
      take: QUEUED_SWEEP_BATCH_SIZE,
    });
    if (candidates.length === 0) return 0;

    const keyOf = (target: { publicId: string; retryCount: number }): string => publishingExecuteIdempotencyKey(target.publicId, target.retryCount);
    const liveJobs = await this.prisma.backgroundJob.findMany({
      where: { jobType: "publishing.execute.v1", status: { in: ["QUEUED", "RUNNING"] }, idempotencyKey: { in: candidates.map(keyOf) } },
      select: { workspaceId: true, idempotencyKey: true },
    });
    const live = new Set(liveJobs.map((job) => `${job.workspaceId}|${job.idempotencyKey}`));

    let failed = 0;
    for (const target of candidates) {
      if (live.has(`${target.workspaceId}|${keyOf(target)}`)) continue;
      const moved = await this.prisma.$transaction(async (tx) => {
        // Guarded on the exact state that was judged: still QUEUED, same
        // generation, still untouched since before the cutoff. A worker
        // that claims it (-> PUBLISHING) or a user who cancels it in the
        // meantime wins.
        const updated = await tx.publicationTarget.updateMany({
          where: { id: target.id, status: "QUEUED", retryCount: target.retryCount, updatedAt: { lt: cutoff } },
          data: { status: "FAILED", lastErrorCode: PUBLISHING_DISPATCH_LOST, lastErrorMessageSafe: "This publication could not be handed to the publishing queue and never started. It is safe to retry." },
        });
        if (updated.count !== 1) return false;
        await tx.publishAttempt.create({ data: { publicationTargetId: target.id, fromStatus: "QUEUED", toStatus: "FAILED", detail: { errorCode: PUBLISHING_DISPATCH_LOST, classification: "retryable" } } });
        return true;
      });
      if (moved) {
        failed += 1;
        this.logger.warn({ publicationTargetPublicId: target.publicId }, "QUEUED target with no live execution job moved to FAILED (dispatch was lost)");
      }
    }
    return failed;
  }
}
