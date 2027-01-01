import { Inject, Injectable } from "@nestjs/common";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import {
  MEDIA_IMAGE_GENERATE_V1_MANIFEST,
  MediaProviderError,
  MediaProviderErrorCode,
  PermanentProcessorError,
  type ImageAspectRatio,
  type ImageGenerationProviderRegistry,
  type MediaImageGenerateV1Payload,
  type MediaImageGenerateV1Result,
  type ProcessorContext,
  type ProcessorHandler,
} from "@myev/shared";
import type { Prisma } from "../../../../api/generated/prisma";
import { assertJobWorkspaceBinding, PrismaService } from "@myev/worker-core";
import { IMAGE_PROVIDER_REGISTRY } from "../../media-provider/media-provider-registry.module";
import { resolveImageProviderId } from "../../media-provider/media-provider-client-factory";
import { MediaAssetWriterService } from "@myev/worker-core";
import { ConfigService } from "@nestjs/config";
import type { WorkerConfig } from "../../config/configuration";

/**
 * Module 7 Phase 7.4 — `media.image-generate.v1` processor (MEDIA queue).
 * Generates one image via the configured image provider, persists it as
 * an ACTIVE MediaAsset, and records usage/cost on the media_jobs row. A
 * COMPLETED job never satisfies a Video gate on its own — the persisted
 * ACTIVE MediaAsset is the authority (the API reconciles from it).
 *
 * Mirrors `AiExecuteProcessor`: never creates the media_jobs row (the
 * API's MediaJobSubmissionService did), only ever advances an existing
 * one; atomic fenced claim on backgroundJobId; transient provider
 * failure reverts to QUEUED for Module 1F to reschedule.
 */
@Injectable()
export class MediaImageGenerateProcessor {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(IMAGE_PROVIDER_REGISTRY) private readonly registry: ImageGenerationProviderRegistry,
    private readonly writer: MediaAssetWriterService,
    private readonly config: ConfigService<WorkerConfig, true>,
    @InjectPinoLogger(MediaImageGenerateProcessor.name) private readonly logger: PinoLogger,
  ) {}

  readonly handle: ProcessorHandler<MediaImageGenerateV1Payload, MediaImageGenerateV1Result> = async (
    payload: MediaImageGenerateV1Payload,
    context: ProcessorContext,
  ): Promise<MediaImageGenerateV1Result> => {
    const job = await this.prisma.mediaJob.findFirst({ where: { publicId: payload.mediaJobPublicId } });
    if (!job) throw new PermanentProcessorError("MEDIA_JOB_NOT_FOUND", "Referenced media job does not exist.");
    if (["COMPLETED", "FAILED", "TIMED_OUT"].includes(job.status)) return { mediaJobPublicId: job.publicId };
    if (job.operation !== "IMAGE_GENERATE") throw new PermanentProcessorError("MEDIA_JOB_WRONG_OPERATION", "media job is not an image generation.");

    // Audit remediation (tenant binding) — see assertJobWorkspaceBinding.
    await assertJobWorkspaceBinding(this.prisma, context.jobId, job.workspaceId);

    // Audit remediation: the claim pins `startedAt` to a known value,
    // which — with RUNNING and this BackgroundJob's id — identifies THIS
    // execution. Every later write is fenced on it (see `owned`).
    let startedAt = job.startedAt ?? new Date();
    const claimed = await this.prisma.mediaJob.updateMany({
      where: { id: job.id, status: "QUEUED" },
      data: { status: "RUNNING", startedAt, backgroundJobId: context.jobId },
    });
    if (claimed.count === 0) {
      // Audit remediation: not QUEUED any more. If it is RUNNING under
      // THIS SAME BackgroundJob, this delivery is the engine's own retry of
      // an attempt that never reached a terminal write (worker crash, or
      // the engine-side timeout) — re-claim and run again instead of
      // reporting a false success that left the row RUNNING forever.
      // The fresh `startedAt` takes ownership away from that earlier
      // attempt, should it still be running.
      startedAt = new Date();
      const reclaimed = await this.prisma.mediaJob.updateMany({ where: { id: job.id, status: "RUNNING", backgroundJobId: context.jobId }, data: { startedAt } });
      if (reclaimed.count === 0) {
        this.logger.info({ mediaJobPublicId: job.publicId }, "media.image-generate.v1: already claimed — skipping");
        return { mediaJobPublicId: job.publicId };
      }
    }

    // Audit remediation: terminal and re-queue writes used to be
    // unconditional updates by id, so an attempt that had been replaced
    // (see the re-claim above) could finish late and overwrite its
    // successor's result. A write that no longer owns the row is dropped
    // and logged, never forced.
    const owned = async (data: Prisma.MediaJobUncheckedUpdateManyInput, what: string): Promise<boolean> => {
      const written = await this.prisma.mediaJob.updateMany({ where: { id: job.id, status: "RUNNING", backgroundJobId: context.jobId, startedAt }, data });
      if (written.count === 1) return true;
      this.logger.warn({ mediaJobPublicId: job.publicId, write: what }, "media.image-generate.v1: this attempt no longer owns the media job — write dropped");
      return false;
    };
    const terminal = (status: "FAILED" | "TIMED_OUT", errorCode: string, errorMessageSafe: string): Promise<boolean> =>
      owned({ status, errorCode, errorMessageSafe: errorMessageSafe.slice(0, 500), completedAt: new Date() }, status);
    // A validation failure after the claim must release the row too —
    // throwing alone left it RUNNING behind a dead-lettered job.
    const failPermanently = async (errorCode: string, message: string): Promise<never> => {
      await terminal("FAILED", errorCode, message);
      throw new PermanentProcessorError(errorCode, message);
    };

    const input = job.inputPayload as Record<string, unknown>;
    const prompt = String(input.prompt ?? "");
    const aspectRatio = (input.aspectRatio as ImageAspectRatio) ?? "16:9";
    const purpose = String(input.purpose ?? "scene");
    const existingAssetGroupId = typeof input.existingAssetGroupId === "string" ? input.existingAssetGroupId : null;
    if (!job.createdById) return failPermanently("MEDIA_JOB_NO_ACTOR", "media job has no creating user.");
    const createdById = job.createdById;

    const providerId = resolveImageProviderId(this.registry, this.config.get("mediaProviders", { infer: true }));
    const provider = this.registry.resolve(providerId);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), MEDIA_IMAGE_GENERATE_V1_MANIFEST.timeout - 5_000);
    // Audit remediation: also stop when the engine aborts this execution.
    const onEngineAbort = (): void => controller.abort();
    if (context.signal?.aborted) controller.abort();
    else context.signal?.addEventListener("abort", onEngineAbort, { once: true });
    try {
      const result = await provider.generate(
        { prompt, aspectRatio, styleGuidance: typeof input.styleGuidance === "string" ? input.styleGuidance : undefined, workspaceId: job.workspaceId, contentItemId: job.contentItemId ?? undefined, correlationId: job.correlationId },
        controller.signal,
      );
      clearTimeout(timeout);

      const written = await this.writer.write({
        workspaceId: job.workspaceId,
        contentItemId: job.contentItemId!,
        createdById,
        assetType: "IMAGE",
        body: result.imageBytes,
        declaredMimeType: result.mimeType,
        originalFilename: `${purpose}-${(input.sceneId as string) ?? "thumbnail"}`,
        assetGroupId: existingAssetGroupId,
        metadata: { provider: result.provider, model: result.model, width: result.width, height: result.height, purpose, prompt: prompt.slice(0, 500), correlationId: job.correlationId },
      });

      const completed = await owned(
        {
          status: "COMPLETED",
          providerUsed: result.provider,
          modelUsed: result.model,
          usageMetadata: (result.usage ?? null) as unknown as Prisma.InputJsonValue,
          ...(result.costEstimate !== undefined ? { costEstimate: result.costEstimate } : {}),
          outputPayload: { mediaAssetPublicId: written.publicId, mediaAssetGroupId: written.assetGroupId, width: result.width, height: result.height } as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
        "COMPLETED",
      );
      if (!completed) {
        // Another attempt owns the job now and its result stands; the
        // asset this attempt stored is simply never linked as the output.
        this.logger.warn({ mediaJobPublicId: job.publicId, unreferencedMediaAssetPublicId: written.publicId }, "media.image-generate.v1: superseded attempt finished — output not linked");
        return { mediaJobPublicId: job.publicId };
      }
      this.logger.info({ mediaJobPublicId: job.publicId, mediaAssetPublicId: written.publicId }, "media.image-generate.v1: completed");
      return { mediaJobPublicId: job.publicId };
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof PermanentProcessorError) {
        await terminal("FAILED", err.errorCode, err.errorMessageSafe);
        throw err;
      }
      const pe =
        err instanceof MediaProviderError
          ? err
          : new MediaProviderError(controller.signal.aborted ? MediaProviderErrorCode.TIMEOUT : MediaProviderErrorCode.UNKNOWN, "Image generation failed.", "unknown");
      const maxAttempts = MEDIA_IMAGE_GENERATE_V1_MANIFEST.defaultRetryPolicy?.maxAttempts ?? 1;
      if (pe.retryable && context.attempt < maxAttempts) {
        await owned({ status: "QUEUED", errorCode: pe.code, errorMessageSafe: pe.messageSafe }, "QUEUED");
        this.logger.warn({ mediaJobPublicId: job.publicId, code: pe.code, attempt: context.attempt }, "media.image-generate.v1: transient failure — reverted to QUEUED");
        throw new Error(pe.messageSafe);
      }
      const status = pe.code === MediaProviderErrorCode.TIMEOUT ? "TIMED_OUT" : "FAILED";
      await terminal(status, pe.code, pe.messageSafe);
      throw new PermanentProcessorError(pe.code, pe.messageSafe);
    } finally {
      context.signal?.removeEventListener("abort", onEngineAbort);
    }
  };
}
