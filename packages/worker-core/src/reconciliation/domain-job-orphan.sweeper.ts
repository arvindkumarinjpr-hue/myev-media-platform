import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from "@nestjs/common";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "../prisma/prisma.service";

const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH_SIZE = 100;
export const DOMAIN_JOB_ORPHAN_ERROR_CODE = "JOB_EXECUTION_INTERRUPTED";
const ORPHAN_ERROR_MESSAGE_SAFE = "The job did not finish (its worker stopped or timed out) and has no retries left. It is safe to run it again.";

type OrphanStatus = "FAILED" | "TIMED_OUT";

/**
 * Audit remediation — closes the "stage stuck GENERATING / RUNNING
 * forever" gap for every domain job that rides on a BackgroundJob
 * (AiJob, MediaJob, VideoRenderJob).
 *
 * A domain job row is moved to a terminal status only by its own
 * processor. When that processor never reaches its terminal write — the
 * engine-side timeout fired (BullMqWorkerManager records the
 * BackgroundJob TIMED_OUT while the handler is abandoned), or the worker
 * crashed and BackgroundJobReconciliationManager dead-lettered the
 * BackgroundJob after its last attempt — the BackgroundJob is terminal
 * but the domain row stays QUEUED/RUNNING. The Blog/Video pipelines only
 * react to a terminal domain row, so the stage showed "generating"
 * indefinitely and refused a regenerate.
 *
 * This sweeper mirrors a dead BackgroundJob's outcome onto its domain
 * row, and nothing else: no provider call, no enqueue. The pipelines'
 * existing FAILED/TIMED_OUT handling then marks the stage FAILED, which
 * already permits a regenerate. Every write is status-guarded, so it is
 * safe on multiple instances / in every worker process, and can never
 * overwrite a result a live attempt has just written.
 */
@Injectable()
export class DomainJobOrphanSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(DomainJobOrphanSweeper.name) private readonly logger: PinoLogger,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Public for tests; returns how many domain rows were moved to a terminal status. */
  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const orphanWhere = { status: { in: ["QUEUED", "RUNNING"] as ("QUEUED" | "RUNNING")[] }, backgroundJob: { status: { in: ["FAILED", "TIMED_OUT"] as OrphanStatus[] } } };
      const select = { id: true, publicId: true, backgroundJob: { select: { status: true } } } as const;
      const terminalData = (status: OrphanStatus) => ({ status, errorCode: DOMAIN_JOB_ORPHAN_ERROR_CODE, errorMessageSafe: ORPHAN_ERROR_MESSAGE_SAFE, completedAt: new Date() });
      const outcome = (row: { backgroundJob: { status: string } | null }): OrphanStatus => (row.backgroundJob?.status === "TIMED_OUT" ? "TIMED_OUT" : "FAILED");
      const live = { in: ["QUEUED", "RUNNING"] as ("QUEUED" | "RUNNING")[] };
      let recovered = 0;

      for (const row of await this.prisma.aiJob.findMany({ where: orphanWhere, select, take: SWEEP_BATCH_SIZE })) {
        const updated = await this.prisma.aiJob.updateMany({ where: { id: row.id, status: live }, data: terminalData(outcome(row)) });
        recovered += this.report("ai_job", row.publicId, updated.count);
      }
      for (const row of await this.prisma.mediaJob.findMany({ where: orphanWhere, select, take: SWEEP_BATCH_SIZE })) {
        const updated = await this.prisma.mediaJob.updateMany({ where: { id: row.id, status: live }, data: terminalData(outcome(row)) });
        recovered += this.report("media_job", row.publicId, updated.count);
      }
      for (const row of await this.prisma.videoRenderJob.findMany({ where: orphanWhere, select, take: SWEEP_BATCH_SIZE })) {
        const updated = await this.prisma.videoRenderJob.updateMany({ where: { id: row.id, status: live }, data: terminalData(outcome(row)) });
        recovered += this.report("video_render_job", row.publicId, updated.count);
      }
      return recovered;
    } catch (err) {
      this.logger.error({ err }, "orphaned domain job sweep failed");
      return 0;
    } finally {
      this.running = false;
    }
  }

  private report(kind: string, publicId: string, count: number): number {
    if (count !== 1) return 0;
    this.logger.warn({ kind, publicId }, "orphaned domain job (dead BackgroundJob) moved to a terminal status");
    return 1;
  }
}
