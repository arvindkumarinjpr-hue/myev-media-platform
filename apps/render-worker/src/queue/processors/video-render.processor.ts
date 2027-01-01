import { createHash } from "crypto";
import { promises as fs } from "fs";
import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import {
  MEDIA_VIDEO_RENDER_V1_MANIFEST,
  PermanentProcessorError,
  parseMp4,
  resolveExportProfile,
  validateVideoRenderInput,
  type MediaVideoRenderV1Payload,
  type MediaVideoRenderV1Result,
  type ProcessorContext,
  type ProcessorHandler,
  type VideoRenderInputV1,
} from "@myev/shared";
import type { Prisma } from "../../../../api/generated/prisma";
import type { WorkerConfig } from "../../config/configuration";
import { assertJobWorkspaceBinding, PrismaService } from "@myev/worker-core";
import { MediaAssetWriterService } from "@myev/worker-core";
import { MediaStorageService } from "@myev/worker-core";
import { RENDER_ENGINE, type MaterializedAsset, type RenderEngine } from "../../render/render-engine.interface";
import { RenderTempDir } from "../../render/render-temp";

/**
 * Module 7 Phase 7.5 — `media.video-render.v1` processor. Runs ONLY in
 * the dedicated render/media worker (WORKER_QUEUES includes MEDIA); the
 * general SYSTEM/AI worker never binds this handler (checkpoint §27).
 *
 * Flow (checkpoint §12): load the frozen render snapshot → validate →
 * materialize every private input asset into a job-scoped temp dir →
 * render via the configured engine → inspect the produced file → verify
 * geometry against the export profile → checksum → persist an ACTIVE
 * VIDEO MediaAsset → write the render-job output metadata → terminal
 * state. A COMPLETED job without a valid persisted VIDEO MediaAsset can
 * never satisfy Gate #4 — that is the API's reconciliation's job, not a
 * flag this processor sets.
 */
@Injectable()
export class VideoRenderProcessor {
  private readonly durationToleranceMs = 1500;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: MediaStorageService,
    private readonly writer: MediaAssetWriterService,
    private readonly config: ConfigService<WorkerConfig, true>,
    @Inject(RENDER_ENGINE) private readonly engine: RenderEngine,
    @InjectPinoLogger(VideoRenderProcessor.name) private readonly logger: PinoLogger,
  ) {}

  readonly handle: ProcessorHandler<MediaVideoRenderV1Payload, MediaVideoRenderV1Result> = async (
    payload: MediaVideoRenderV1Payload,
    context: ProcessorContext,
  ): Promise<MediaVideoRenderV1Result> => {
    const job = await this.prisma.videoRenderJob.findFirst({ where: { publicId: payload.videoRenderJobPublicId } });
    if (!job) throw new PermanentProcessorError("VIDEO_RENDER_JOB_NOT_FOUND", "Referenced render job does not exist.");
    if (["COMPLETED", "FAILED", "TIMED_OUT"].includes(job.status)) return { videoRenderJobPublicId: job.publicId };

    // Audit remediation (tenant binding): the payload only names a render
    // job by public id. Prove it belongs to the workspace the
    // BackgroundJob was created for before touching it — see
    // assertJobWorkspaceBinding. Nothing is written to the row: it is not
    // this job's to fail.
    await assertJobWorkspaceBinding(this.prisma, context.jobId, job.workspaceId);

    // Audit remediation: the claim also fixes THIS execution's identity.
    // `attempt` and `startedAt` are pinned to known values by it, and
    // every later write is fenced on them (see `owned` below). Matching
    // on `attempt` as well means the row cannot have been re-queued and
    // re-claimed between the read above and this write.
    let startedAt = job.startedAt ?? new Date();
    let fence: Prisma.VideoRenderJobWhereInput = { id: job.id, status: "RUNNING", backgroundJobId: context.jobId, attempt: job.attempt + 1, startedAt };
    const claimed = await this.prisma.videoRenderJob.updateMany({
      where: { id: job.id, status: "QUEUED", attempt: job.attempt },
      data: { status: "RUNNING", startedAt, backgroundJobId: context.jobId, attempt: { increment: 1 } },
    });
    if (claimed.count === 0) {
      // Audit remediation: not QUEUED any more. If it is RUNNING under
      // THIS SAME BackgroundJob, this delivery is the engine's own retry of
      // an attempt that never reached a terminal write (worker crash, or
      // the engine-side timeout) — re-claim and run again instead of
      // reporting a false success that left the row RUNNING forever.
      // The fresh `startedAt` is what takes ownership away from that
      // earlier attempt, should it still be running.
      startedAt = new Date();
      fence = { id: job.id, status: "RUNNING", backgroundJobId: context.jobId, startedAt };
      const reclaimed = await this.prisma.videoRenderJob.updateMany({ where: { id: job.id, status: "RUNNING", backgroundJobId: context.jobId }, data: { startedAt } });
      if (reclaimed.count === 0) return { videoRenderJobPublicId: job.publicId };
    }

    // Audit remediation: every write below used to be an unconditional
    // update by id. An attempt that had been replaced (see the re-claim
    // above) could then finish late and overwrite its successor's result
    // — COMPLETED by a stale FAILED/TIMED_OUT, or a RUNNING retry flipped
    // back to QUEUED. A write that no longer owns the row is dropped and
    // logged, never forced.
    const owned = async (data: Prisma.VideoRenderJobUncheckedUpdateManyInput, what: string): Promise<boolean> => {
      const written = await this.prisma.videoRenderJob.updateMany({ where: fence, data });
      if (written.count === 1) return true;
      this.logger.warn({ videoRenderJobPublicId: job.publicId, write: what }, "media.video-render.v1: this attempt no longer owns the render job — write dropped");
      return false;
    };
    const terminal = (status: "FAILED" | "TIMED_OUT", errorCode: string, errorMessageSafe: string): Promise<boolean> =>
      owned({ status, errorCode, errorMessageSafe: errorMessageSafe.slice(0, 500), completedAt: new Date() }, status);

    if (!job.createdById) {
      // Audit remediation: this used to throw straight after the claim,
      // leaving the row RUNNING forever behind a dead-lettered job.
      await terminal("FAILED", "VIDEO_RENDER_NO_ACTOR", "Render job has no creating user.");
      throw new PermanentProcessorError("VIDEO_RENDER_NO_ACTOR", "Render job has no creating user.");
    }
    const createdById = job.createdById;

    const structural = validateVideoRenderInput(job.renderInputSnapshot);
    if (!structural.ok) {
      await terminal("FAILED", "VIDEO_RENDER_INPUT_INVALID", `render snapshot invalid: ${structural.errors.slice(0, 3).join("; ")}`);
      throw new PermanentProcessorError("VIDEO_RENDER_INPUT_INVALID", "The frozen render input snapshot failed validation.");
    }
    const input = job.renderInputSnapshot as unknown as VideoRenderInputV1;
    const profile = resolveExportProfile(input.exportProfileId);
    const renderCfg = this.config.get("render", { infer: true });

    const workspace = await this.prisma.workspace.findUniqueOrThrow({ where: { id: job.workspaceId }, select: { publicId: true } });
    const temp = await RenderTempDir.create(renderCfg.tempDir, job.publicId, workspace.publicId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MEDIA_VIDEO_RENDER_V1_MANIFEST.timeout - 10_000);
    // Audit remediation: also stop when the ENGINE aborts this execution
    // (its own timeout). The local timer above normally fires first; this
    // covers the time spent before it was armed and any future change to
    // either limit.
    const onEngineAbort = (): void => controller.abort();
    if (context.signal?.aborted) controller.abort();
    else context.signal?.addEventListener("abort", onEngineAbort, { once: true });

    try {
      // --- Materialize every private input asset (checkpoint §16/§28) ---
      const assets: MaterializedAsset[] = [];
      const fetchOne = async (slot: string, objectKey: string, maxBytes: number): Promise<void> => {
        let bytes: Buffer;
        try {
          bytes = await this.storage.getBytes(objectKey, maxBytes, controller.signal);
        } catch (err) {
          const e = err as { message?: string; name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
          const status = e.$metadata?.httpStatusCode;
          const notFound =
            status === 404 ||
            e.name === "NoSuchKey" ||
            e.name === "NotFound" ||
            e.Code === "NoSuchKey" ||
            /no body|NoSuchKey|NotFound|not exist|404/i.test(e.message ?? "");
          if (notFound) {
            throw new PermanentProcessorError("VIDEO_RENDER_ASSET_MISSING", `A required render asset is missing from storage (${slot}).`);
          }
          throw new Error(`failed to materialize render asset (${slot}): ${e.message ?? "unknown"}`);
        }
        const localPath = temp.file(`${slot}-${objectKey.split("/").pop() ?? "asset"}`);
        await fs.writeFile(localPath, bytes);
        assets.push({ slot, objectKey, bytes, localPath });
      };

      for (const scene of input.scenes) await fetchOne(scene.sceneId, scene.asset.objectKey, this.config.get("media", { infer: true }).maxImageBytes);
      await fetchOne("audio", input.audio.objectKey, this.config.get("media", { infer: true }).maxAudioBytes);
      await fetchOne("subtitles", input.subtitles.objectKey, this.config.get("media", { infer: true }).maxSubtitleBytes);

      // --- Render ---
      const result = await this.engine.render(input, { workDir: temp.path, assets, signal: controller.signal });
      clearTimeout(timer);

      if (result.videoBytes.length === 0) throw new PermanentProcessorError("VIDEO_RENDER_EMPTY_OUTPUT", "The render produced no bytes.");
      if (result.videoBytes.length > renderCfg.maxOutputBytes) throw new PermanentProcessorError("VIDEO_RENDER_TOO_LARGE", "The rendered file exceeds the size limit.");

      // --- Inspect the ACTUAL produced file (checkpoint §13) ---
      const info = parseMp4(result.videoBytes);
      if (!info.ok || info.width === null || info.height === null || info.durationMs === null) {
        throw new PermanentProcessorError("VIDEO_RENDER_OUTPUT_INVALID", `Rendered file failed technical inspection: ${info.errors.join("; ")}`);
      }
      if (info.width !== profile.width || info.height !== profile.height) {
        throw new PermanentProcessorError("VIDEO_RENDER_RESOLUTION_MISMATCH", `Rendered ${info.width}x${info.height} does not match export profile ${profile.width}x${profile.height}.`);
      }
      if (Math.abs(info.durationMs - input.expectedDurationMs) > this.durationToleranceMs) {
        throw new PermanentProcessorError("VIDEO_RENDER_DURATION_MISMATCH", `Rendered duration ${info.durationMs}ms drifts from the expected ${input.expectedDurationMs}ms.`);
      }

      const checksum = createHash("sha256").update(result.videoBytes).digest("hex");

      // --- Persist as an ACTIVE VIDEO MediaAsset (new version chain per re-render) ---
      const priorGroup = await this.prisma.videoRenderJob.findFirst({
        where: { workspaceId: job.workspaceId, contentItemId: job.contentItemId, status: "COMPLETED", outputMediaAssetGroupId: { not: null }, id: { not: job.id } },
        orderBy: { completedAt: "desc" },
        select: { outputMediaAssetGroupId: true },
      });

      const written = await this.writer.write({
        workspaceId: job.workspaceId,
        contentItemId: job.contentItemId,
        createdById,
        assetType: "VIDEO",
        body: result.videoBytes,
        declaredMimeType: result.mimeType,
        originalFilename: `render-${input.exportProfileId.toLowerCase()}`,
        assetGroupId: priorGroup?.outputMediaAssetGroupId ?? null,
        metadata: {
          renderJobPublicId: job.publicId,
          exportProfileId: input.exportProfileId,
          width: info.width,
          height: info.height,
          durationMs: info.durationMs,
          fps: input.fps,
          videoCodec: result.videoCodec,
          audioCodec: result.audioCodec,
          container: result.container,
          renderEngine: result.engine,
          renderEngineVersion: result.engineVersion,
          renderInputVersion: job.renderInputVersion,
          scriptVersionHash: job.scriptVersionHash,
          correlationId: job.correlationId,
        },
      });

      const completed = await owned(
        {
          status: "COMPLETED",
          outputMediaAssetPublicId: written.publicId,
          outputMediaAssetGroupId: written.assetGroupId,
          outputWidth: info.width,
          outputHeight: info.height,
          outputDurationMs: info.durationMs,
          outputFps: input.fps,
          outputByteSize: BigInt(result.videoBytes.length),
          outputChecksumSha256: checksum,
          outputContainer: result.container,
          outputVideoCodec: result.videoCodec,
          outputAudioCodec: result.audioCodec,
          renderEngine: result.engine,
          renderEngineVersion: result.engineVersion,
          completedAt: new Date(),
        },
        "COMPLETED",
      );
      if (!completed) {
        // The render finished but another attempt owns the job now. Its
        // result stands; the video asset this attempt just stored is left
        // unreferenced (it is never linked as the job's output).
        this.logger.warn({ videoRenderJobPublicId: job.publicId, unreferencedMediaAssetPublicId: written.publicId }, "media.video-render.v1: superseded attempt finished — output not linked");
        return { videoRenderJobPublicId: job.publicId };
      }

      this.logger.info(
        { videoRenderJobPublicId: job.publicId, outputMediaAssetPublicId: written.publicId, width: info.width, height: info.height, durationMs: info.durationMs, engine: result.engine },
        "media.video-render.v1: completed",
      );
      return { videoRenderJobPublicId: job.publicId };
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof PermanentProcessorError) {
        await terminal("FAILED", err.errorCode, err.errorMessageSafe);
        throw err;
      }
      const timedOut = controller.signal.aborted;
      const maxAttempts = MEDIA_VIDEO_RENDER_V1_MANIFEST.defaultRetryPolicy?.maxAttempts ?? 1;
      if (!timedOut && context.attempt < maxAttempts) {
        // FR-VID-007: a transient failure re-queues (resume-not-restart —
        // a fresh attempt re-materializes and re-renders; no partial state
        // is trusted).
        //
        // Audit remediation: the raw error text used to be stored in
        // `errorMessageSafe`, which the API returns to the browser — and
        // a storage/Chromium/FFmpeg error carries bucket names, object
        // keys and local paths. The detail goes to the log; the row gets
        // a curated message.
        this.logger.warn({ err, videoRenderJobPublicId: job.publicId, attempt: context.attempt }, "media.video-render.v1: transient failure — re-queued");
        await owned({ status: "QUEUED", errorCode: "VIDEO_RENDER_TRANSIENT", errorMessageSafe: "The render hit a temporary problem and is being retried." }, "QUEUED");
        throw err instanceof Error ? err : new Error("render failed");
      }
      if (!timedOut) this.logger.error({ err, videoRenderJobPublicId: job.publicId }, "media.video-render.v1: failed");
      await terminal(timedOut ? "TIMED_OUT" : "FAILED", timedOut ? "VIDEO_RENDER_TIMEOUT" : "VIDEO_RENDER_FAILED", timedOut ? "The render exceeded its time limit." : "The render failed.");
      throw new PermanentProcessorError(timedOut ? "VIDEO_RENDER_TIMEOUT" : "VIDEO_RENDER_FAILED", timedOut ? "The render exceeded its time limit." : "The render failed.");
    } finally {
      context.signal?.removeEventListener("abort", onEngineAbort);
      await temp.cleanup();
    }
  };
}
