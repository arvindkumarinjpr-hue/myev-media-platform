import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "@myev/worker-core";
import type { WorkerConfig } from "../config/configuration";
import { PUBLISHING_EXECUTION_STALE_AFTER_MS, PublishingExecutionService } from "./publishing-execution.service";

const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH_SIZE = 50;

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
 * It never calls a provider and never enqueues anything — recovery here
 * only makes the target actionable again; a human (or the same job's own
 * automatic retry) decides to publish again. Only runs in a process that
 * actually consumes the PUBLISHING queue. Multi-instance safe: the
 * underlying write is a status-guarded `updateMany`.
 */
@Injectable()
export class PublishingStaleTargetSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly execution: PublishingExecutionService,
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

  /** Public for tests; returns how many targets were moved to FAILED. */
  async sweep(now: Date = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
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
    } catch (err) {
      this.logger.error({ err }, "stale PUBLISHING target sweep failed");
      return 0;
    } finally {
      this.running = false;
    }
  }
}
