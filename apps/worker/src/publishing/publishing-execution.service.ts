import { Injectable, Logger } from "@nestjs/common";
import {
  assertPublicationTargetTransition,
  isFacebookCheckpoint,
  isInstagramUploadCheckpoint,
  isYouTubeUploadCheckpoint,
  PermanentProcessorError,
  PUBLISHING_CHECKPOINT_CLEARED_TYPE,
  PUBLISHING_EXECUTE_V1_MANIFEST,
  PublishingDomainError,
  PublishingProviderPermanentError,
  PublishingProviderRetryableError,
  resolveBlogPublishingContent,
  type EncryptedCredential,
  type PublishingContentPayload,
  type PublishingExecutionCallbacks,
  type PublishingMediaReader,
  type PublishingPublishInput,
  type PublishingPublishResult,
} from "@myev/shared";
import { assertJobWorkspaceBinding, PrismaService } from "@myev/worker-core";
import type { Prisma, PublicationTargetStatus, PublishingChannelType } from "../../../api/generated/prisma";
import { PublishingCredentialConfigurationError, PublishingCredentialCryptoService, PublishingCredentialDecryptionError } from "./publishing-credential-crypto.service";
import { PublishingMediaReaderService } from "./publishing-media-reader.service";
import { PublishingProviderNotConfiguredError, PublishingProviderResolverService, type ResolvedPublishingChannelContext } from "./publishing-provider-resolver.service";
import { PublishingReadinessService } from "./publishing-readiness.service";

/**
 * Module 9 Phase 9.5 pre-merge security correction — the checkpoint
 * envelope shape written to `PublishAttempt.detail`'s `PUBLISHING ->
 * PUBLISHING` rows. A checkpoint's logical payload (e.g. YouTube's
 * `uploadSessionUri`, Instagram's `containerId`) is treated as sensitive
 * capability data (a bearer can query/resume/act on the upload without
 * separately presenting the credential), so it is AES-256-GCM-encrypted
 * (reusing the exact same shared primitive/keying `ChannelCredential`
 * itself uses — see `PublishingCredentialCryptoService`) before it is
 * ever persisted. `checkpointType` is a forward-compatible discriminator
 * (Module 9 Phase 9.6 adds two more literals for Facebook/Instagram, each
 * with its own structural shape) — not a version field (the crypto
 * envelope's own `keyVersion` already covers key rotation).
 */
const CHECKPOINT_TYPES: Partial<Record<PublishingChannelType, string>> = {
  YOUTUBE: "YOUTUBE_RESUMABLE_UPLOAD",
  FACEBOOK: "FACEBOOK_PAGE_POST_ATTEMPT",
  INSTAGRAM: "INSTAGRAM_CONTAINER_UPLOAD",
};

/**
 * Which channel types checkpoint at all (WordPress never does — a
 * single-request publish), and how to structurally validate EACH one's
 * own decrypted payload shape. Reuses each provider's own exported type
 * guard (single source of truth for "what a valid checkpoint looks like"
 * — never re-derived here) rather than a generic/weak check, exactly
 * mirroring the discipline the pre-merge security correction established
 * for YouTube: a checkpoint validated against the WRONG channel's shape
 * must never be treated as valid.
 */
const CHECKPOINT_VALIDATORS: Partial<Record<PublishingChannelType, (value: unknown) => boolean>> = {
  YOUTUBE: isYouTubeUploadCheckpoint,
  // Audit remediation: BOTH shapes the Facebook provider saves (the
  // video upload checkpoint and the SOCIAL_POST_ATTEMPTED marker). With
  // the upload-only guard a caption post's marker was judged corrupt and
  // the retry died here with PUBLISHING_CHECKPOINT_UNRECOVERABLE instead
  // of reaching the provider's own FACEBOOK_PUBLISH_OUTCOME_UNKNOWN path
  // — the only one manual reconciliation can act on.
  FACEBOOK: isFacebookCheckpoint,
  INSTAGRAM: isInstagramUploadCheckpoint,
};

interface EncryptedCheckpointEnvelope {
  checkpointType: string;
  encrypted: EncryptedCredential;
}

function isEncryptedCredentialShape(value: unknown): value is EncryptedCredential {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).ciphertext === "string" &&
    typeof (value as Record<string, unknown>).nonce === "string" &&
    typeof (value as Record<string, unknown>).authTag === "string" &&
    typeof (value as Record<string, unknown>).keyVersion === "number"
  );
}

function isEncryptedCheckpointEnvelope(value: unknown): value is EncryptedCheckpointEnvelope {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).checkpointType === "string" && isEncryptedCredentialShape((value as Record<string, unknown>).encrypted);
}

/**
 * The three-way outcome of looking up a target's most recent checkpoint.
 * "none" (no row at all — a target's first-ever attempt, or a provider
 * that never checkpoints) is the ONLY case safe to treat as "start a
 * fresh upload." "unusable" (a row exists but could not be safely
 * recovered — tampered ciphertext, wrong/rotated key, malformed payload)
 * must NEVER be silently collapsed into "none": doing so would let this
 * attempt start a brand-new YouTube upload session while an earlier one
 * may still be in flight or already completed, creating a duplicate
 * external video. The caller (`execute()`) hard-fails on "unusable"
 * before ever invoking the provider.
 */
type CheckpointLoadResult = { outcome: "none" } | { outcome: "valid"; detail: Record<string, unknown> } | { outcome: "unusable" };

/** Mechanically extracts `body.blogDraft` off a fetched ContentVersion's opaque Json `body` — the ONE narrowing step `resolveBlogPublishingContent()`'s own doc comment expects its caller to already have done. Never interprets the extracted value further; that is `parseBlogPublishingDraft()`'s (packages/shared) job alone. */
function extractBlogDraft(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  return (body as Record<string, unknown>).blogDraft;
}

export type PublishingExecutionOutcome =
  | { kind: "success"; externalContentId: string; externalUrl?: string }
  | { kind: "retryable"; errorCode: string; message: string }
  | { kind: "permanent"; errorCode: string; message: string };

/**
 * Module 9 Phase 9.3 — the worker-local coordinator for one publish
 * execution attempt against one PublicationTarget. Reuses the shared
 * lifecycle-transition guard and the shared readiness decision function
 * (via this process's own thin adapters) rather than re-implementing
 * either — the only thing genuinely local to this class is the
 * orchestration order and the append-only PublishAttempt/audit-history
 * bookkeeping.
 *
 * Never talks to a real external channel — only the fixture provider is
 * registered in this phase. Every state transition follows Phase 9.1's
 * frozen ALLOWED_TARGET_TRANSITIONS table exactly, via the shared
 * `assertPublicationTargetTransition` guard — no hidden backdoor status
 * write exists anywhere in this class.
 */
/**
 * How long a PUBLISHING target may show no PublishAttempt activity before
 * its execution is considered dead. `publishing.execute.v1`'s own manifest
 * timeout is 120s (packages/shared/src/queue/jobs/publishing-execute.ts);
 * one extra minute of margin keeps a slow-but-alive attempt from being
 * declared interrupted.
 */
export const PUBLISHING_EXECUTION_STALE_AFTER_MS = 180_000;
export const PUBLISHING_EXECUTION_INTERRUPTED = "PUBLISHING_EXECUTION_INTERRUPTED";
/** Six heartbeats fit inside the staleness window, so a few failed heartbeat writes never make a live execution look dead. */
export const PUBLISHING_EXECUTION_HEARTBEAT_INTERVAL_MS = 30_000;
export const PUBLISHING_EXECUTION_SUPERSEDED = "PUBLISHING_EXECUTION_SUPERSEDED";
export const PUBLISHING_EXECUTION_TIMED_OUT = "PUBLISHING_EXECUTION_TIMED_OUT";
export const PUBLISHING_EXECUTION_PREPARATION_FAILED = "PUBLISHING_EXECUTION_PREPARATION_FAILED";
export const PUBLISHING_COMPLETION_WRITE_FAILED = "PUBLISHING_COMPLETION_WRITE_FAILED";
const COMPLETION_WRITE_ATTEMPTS = 3;
const COMPLETION_WRITE_RETRY_DELAY_MS = 500;
const SUPERSEDED_MESSAGE = "Another execution took over this publication target; this attempt's result was discarded.";

export interface PublishingExecutionOptions {
  /** The BackgroundJob driving this execution — when given, its workspace must be the payload's workspace (tenant binding). */
  backgroundJobId?: string;
  /** Aborted by the queue engine when this execution's timeout fires — see ProcessorContext.signal. */
  signal?: AbortSignal;
}

/**
 * Audit remediation — the identity of ONE execution, established by its
 * own QUEUED -> PUBLISHING claim (see `execute()`). `generation` is the
 * target's `retryCount` at that claim. Every write an execution makes
 * after the claim is conditional on the target still being PUBLISHING at
 * this generation, so an execution that was declared dead and replaced
 * (a stall, an engine timeout whose handler kept running) can no longer
 * overwrite the execution that replaced it — PUBLISHED by a stale
 * FAILED, or the reverse.
 */
interface ExecutionFence {
  targetId: string;
  targetPublicId: string;
  generation: number;
}

interface PreparedExecution {
  providerContext: ResolvedPublishingChannelContext;
  publishInput: PublishingPublishInput;
  channelAccountPublicId: string;
  needsMediaReader: boolean;
}

function executionTimedOutError(): PublishingProviderRetryableError {
  return new PublishingProviderRetryableError(PUBLISHING_EXECUTION_TIMED_OUT, "The publishing attempt exceeded its time limit and was stopped. It will be retried.");
}

/**
 * Audit remediation — how an aborted execution actually stops. Providers
 * transfer media in chunks through this reader, so refusing the next read
 * once the engine has aborted ends an upload at the next chunk boundary
 * without any provider needing to know about AbortSignal. Checkpoint
 * writes are deliberately NOT refused on abort: a provider that is about
 * to make its one non-idempotent call must still be able to record that.
 */
function abortableMediaReader(reader: PublishingMediaReader, signal: AbortSignal | undefined): PublishingMediaReader {
  if (!signal) return reader;
  const assertNotAborted = (): void => {
    if (signal.aborted) throw executionTimedOutError();
  };
  return {
    headObject: async (mediaAssetPublicId) => {
      assertNotAborted();
      return reader.headObject(mediaAssetPublicId);
    },
    readRange: async (mediaAssetPublicId, start, end) => {
      assertNotAborted();
      return reader.readRange(mediaAssetPublicId, start, end);
    },
  };
}

@Injectable()
export class PublishingExecutionService {
  private readonly logger = new Logger(PublishingExecutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PublishingProviderResolverService,
    private readonly readiness: PublishingReadinessService,
    private readonly mediaReaderService: PublishingMediaReaderService,
    private readonly crypto: PublishingCredentialCryptoService,
  ) {}

  /**
   * `workspacePublicId` (not the internal id) — matches the durable job
   * payload's own field naming (never an internal id crosses the queue
   * boundary). Resolved to the internal id here, as this class's own
   * first mechanical step, so every subsequent lookup stays workspace-
   * scoped exactly like every other service in this codebase — never
   * trusting the target row's own embedded workspaceId blindly.
   */
  async execute(workspacePublicId: string, targetPublicId: string, options: PublishingExecutionOptions = {}): Promise<PublishingExecutionOutcome> {
    const workspace = await this.prisma.workspace.findUnique({ where: { publicId: workspacePublicId }, select: { id: true } });
    if (!workspace) {
      return { kind: "permanent", errorCode: "PUBLISHING_WORKSPACE_NOT_FOUND", message: "Workspace not found." };
    }
    const workspaceId = workspace.id;

    // Audit remediation (tenant binding): `workspacePublicId` arrives in
    // the job payload. Every lookup below is scoped to it, so it must
    // itself be proven to be the workspace the BackgroundJob being
    // processed belongs to — otherwise a payload naming another
    // workspace would be executed with that workspace's credentials.
    if (options.backgroundJobId) {
      try {
        await assertJobWorkspaceBinding(this.prisma, options.backgroundJobId, workspaceId);
      } catch (err) {
        if (err instanceof PermanentProcessorError) return { kind: "permanent", errorCode: err.errorCode, message: err.errorMessageSafe };
        throw err;
      }
    }

    const target = await this.prisma.publicationTarget.findFirst({ where: { workspaceId, publicId: targetPublicId } });
    if (!target) {
      return { kind: "permanent", errorCode: "PUBLISHING_TARGET_NOT_FOUND", message: "Publication target not found in this workspace." };
    }

    let currentStatus: PublicationTargetStatus = target.status;
    let retryCount = target.retryCount;

    // Audit remediation (stuck-PUBLISHING recovery). A target that is
    // ALREADY PUBLISHING when this handler starts means an earlier
    // execution of it never reached a terminal write: the worker crashed
    // or was redeployed mid-publish, or the engine-side timeout fired and
    // BullMQ is now redelivering. PUBLISHING -> PUBLISHING is not a legal
    // transition, so this used to dead-letter the job and leave the
    // target PUBLISHING forever (no cancel, no retry, and the live-target
    // unique index blocking a fresh publication).
    //  - Still live (the running execution's heartbeat, or any
    //    PublishAttempt row, is newer than the staleness window): another
    //    execution is genuinely still running. Touch nothing; ask the
    //    queue to retry later.
    //  - Stale: the earlier execution is dead. Record PUBLISHING ->
    //    FAILED (guarded, so only one racer wins) and fall through to the
    //    normal FAILED -> QUEUED -> PUBLISHING retry path below. Providers
    //    already reconcile via operationToken/checkpoints before posting.
    if (currentStatus === "PUBLISHING") {
      const recovered = await this.recoverInterruptedExecution(target.id, new Date());
      if (recovered === "in_progress") {
        return { kind: "retryable", errorCode: "PUBLISHING_EXECUTION_IN_PROGRESS", message: "Another execution of this publication target is still in progress." };
      }
      if (recovered === "lost_race") {
        return { kind: "permanent", errorCode: "PUBLISHING_TARGET_CONCURRENT_EXECUTION", message: "Another execution already took over this publication target." };
      }
      currentStatus = "FAILED";
    }

    // BullMqWorkerManager's own automatic retry re-invokes this exact
    // handler for the SAME BullMQ job at a later time — it never
    // performs any PublicationTarget-specific transition itself (that's
    // this domain's own concern, not the generic queue framework's).
    // FAILED -> PUBLISHING is not a legal direct transition (Phase 9.1's
    // frozen table), so on a redelivery this class performs the
    // explicit FAILED -> QUEUED "retry preparation" step itself first
    // (Part O's own recommended model), incrementing retryCount exactly
    // like a manual retry does — an automatic and a manual retry are
    // both genuinely new attempt generations.
    if (currentStatus === "FAILED") {
      try {
        assertPublicationTargetTransition(currentStatus, "QUEUED");
      } catch (err) {
        if (err instanceof PublishingDomainError) {
          return { kind: "permanent", errorCode: err.code, message: err.message };
        }
        throw err;
      }
      const prepared = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.publicationTarget.updateMany({ where: { id: target.id, status: "FAILED", retryCount }, data: { status: "QUEUED", retryCount: { increment: 1 } } });
        if (claimed.count !== 1) return false;
        await tx.publishAttempt.create({ data: { publicationTargetId: target.id, fromStatus: "FAILED", toStatus: "QUEUED", detail: { reason: "automatic_retry_preparation" } } });
        return true;
      });
      if (!prepared) {
        return { kind: "permanent", errorCode: "PUBLISHING_TARGET_CONCURRENT_EXECUTION", message: "Another execution already took over this publication target." };
      }
      currentStatus = "QUEUED";
      retryCount += 1;
    }

    // Terminal/illegal states (PUBLISHED, CANCELLED, or any status that
    // cannot legally reach PUBLISHING) are rejected by the exact same
    // shared domain guard every other Publishing lifecycle write uses —
    // never a status string comparison hand-rolled here.
    try {
      assertPublicationTargetTransition(currentStatus, "PUBLISHING");
    } catch (err) {
      if (err instanceof PublishingDomainError) {
        return { kind: "permanent", errorCode: err.code, message: err.message };
      }
      throw err;
    }

    // Guarded claim: two concurrently delivered jobs for the same target
    // (e.g. two overlapping manual retries) must not both reach the
    // provider — only the one whose conditional update matches proceeds.
    //
    // Audit remediation: the claim is also what gives THIS execution its
    // identity. `retryCount` is incremented by every FAILED -> QUEUED
    // step (here, the API's manual retry, the stale recovery above) and a
    // target can only re-enter PUBLISHING through one, so the pair
    // (status = PUBLISHING, retryCount = <the value claimed here>) names
    // exactly one execution for the life of the target. Every later write
    // this execution makes is fenced on it — see `ExecutionFence`.
    const claimed = await this.recordTransition(target.id, currentStatus, retryCount, "PUBLISHING", { reason: "execution_started" });
    if (!claimed) {
      return { kind: "permanent", errorCode: "PUBLISHING_TARGET_CONCURRENT_EXECUTION", message: "Another execution already took over this publication target." };
    }
    const fence: ExecutionFence = { targetId: target.id, targetPublicId: target.publicId, generation: retryCount };

    // Audit remediation: everything between the claim above and the
    // provider call is plain Postgres/storage reads. An error thrown here
    // (a connection blip, a pool timeout) used to escape with the target
    // left PUBLISHING — un-cancellable and un-retryable until the stale
    // sweeper noticed minutes later. Release the claim instead: nothing
    // external has happened yet, so PUBLISHING -> FAILED (retryable) is
    // both truthful and immediately actionable, and the job's own retry
    // re-enters through the normal FAILED -> QUEUED path.
    let prepared: PreparedExecution | { outcome: PublishingExecutionOutcome };
    try {
      prepared = await this.prepareExecution(fence, workspaceId, target.contentItemId, target.channelAccountId);
    } catch (err) {
      this.logger.error({ err, publicationTargetPublicId: target.publicId }, "publish execution could not be prepared after the claim — releasing the target");
      try {
        return await this.failTarget(fence, PUBLISHING_EXECUTION_PREPARATION_FAILED, "The publishing attempt could not be prepared. It will be retried.", "retryable");
      } catch (releaseErr) {
        // The same fault is most likely still present. The target stays
        // PUBLISHING with no heartbeat, so the stale sweeper releases it.
        this.logger.error({ err: releaseErr, publicationTargetPublicId: target.publicId }, "releasing the claimed target also failed — the stale-target sweeper will recover it");
        return { kind: "retryable", errorCode: PUBLISHING_EXECUTION_PREPARATION_FAILED, message: "The publishing attempt could not be prepared. It will be retried." };
      }
    }
    if ("outcome" in prepared) return prepared.outcome;

    const { providerContext, publishInput, channelAccountPublicId, needsMediaReader } = prepared;
    const signal = options.signal;

    // Module 9 Phase 9.5 — the seam a real, multi-request connector
    // (YouTube's resumable upload; an OAuth refresh) uses to report
    // state back for persistence, entirely through this process's own
    // existing Prisma/crypto boundaries — the provider itself never
    // touches either. mediaReader is constructed whenever there is media
    // to read: always for VIDEO, and for any other type (a SOCIAL_POST
    // with an attached image/reel — audit remediation: this used to be
    // VIDEO-only, so every Instagram social post failed with
    // *_MEDIA_READER_MISSING) once readiness resolved an artifact.
    // WordPress (BLOG, no artifact) never reads it.
    const callbacks: Omit<PublishingExecutionCallbacks, "onCredentialRefreshed"> = {
      saveCheckpoint: (detail) => this.saveCheckpoint(fence, providerContext.channelType, detail),
      clearCheckpoint: () => this.clearCheckpoint(fence, providerContext.channelType),
      mediaReader: needsMediaReader ? abortableMediaReader(this.mediaReaderService.createReader(workspaceId), signal) : undefined,
    };

    // Audit remediation (d): ONLY the provider call is inside this try.
    // `completeTarget` used to sit in it too, so a database error AFTER a
    // successful external publish was caught below, classified as an
    // unknown *provider* failure, marked retryable — and the retry
    // published the same content a second time.
    let result: PublishingPublishResult;
    const stopHeartbeat = this.startHeartbeat(fence, signal);
    try {
      if (signal?.aborted) throw executionTimedOutError();
      result = await this.resolver.withDecryptedCredential(workspaceId, channelAccountPublicId, (decryptedCredential, decryptedVersion) =>
        providerContext.provider.publish(publishInput, decryptedCredential, {
          ...callbacks,
          // Bound to the exact stored credential just decrypted, so a
          // refresh is only written back if the user has not reconnected
          // the channel meanwhile — see DecryptedCredentialVersion.
          onCredentialRefreshed: (newCredential, tokenExpiresAt) => this.resolver.persistRefreshedCredential(workspaceId, channelAccountPublicId, newCredential, tokenExpiresAt, decryptedVersion),
        }),
      );
    } catch (err) {
      stopHeartbeat();
      if (err instanceof PublishingProviderPermanentError) {
        return this.failTarget(fence, err.errorCode, err.message, "permanent");
      }
      if (err instanceof PublishingProviderRetryableError) {
        return this.failTarget(fence, err.errorCode, err.message, "retryable");
      }
      // An unclassified error from the provider (or from credential
      // decryption) is treated as retryable — never permanently failing
      // a target over a genuinely transient/unknown fault — but its
      // message is never persisted verbatim (see failTarget's own doc
      // comment on sanitization).
      this.logger.error({ err, publicationTargetPublicId: target.publicId }, "provider call failed with an unclassified error");
      return this.failTarget(fence, "PUBLISHING_PROVIDER_UNKNOWN_ERROR", "The provider call failed unexpectedly.", "retryable");
    } finally {
      stopHeartbeat();
    }

    // The external publish HAS happened. From here on nothing may turn
    // this execution into a retry: a failure to record it is logged with
    // the external id and reported as permanent, never as retryable.
    return this.recordPublished(fence, result);
  }

  /**
   * Audit remediation — everything a claimed execution needs before it
   * may call the provider. Returns `{ outcome }` when the execution must
   * stop here (the target has already been moved to FAILED by the guarded
   * `failTarget`); throws only for an unexpected infrastructure error,
   * which `execute()` turns into a clean release of the claim.
   */
  private async prepareExecution(fence: ExecutionFence, workspaceId: string, contentItemId: string, channelAccountId: string): Promise<PreparedExecution | { outcome: PublishingExecutionOutcome }> {
    const contentItem = await this.prisma.contentItem.findFirst({ where: { id: contentItemId, workspaceId }, select: { publicId: true, contentType: true, currentVersionId: true } });
    const channelAccount = await this.prisma.publishingChannelAccount.findFirst({ where: { id: channelAccountId, workspaceId }, select: { publicId: true } });
    if (!contentItem || !channelAccount) {
      return { outcome: await this.failTarget(fence, "PUBLISHING_TARGET_REFERENCE_MISSING", "The content item or channel account this target refers to no longer exists.", "permanent") };
    }

    // Execution-time readiness (Part O): always recomputed immediately
    // before any provider call, using the exact same shared decision
    // function apps/api's own readiness endpoint would use — credentials
    // may have expired, the account may have been revoked, or the
    // content may have been archived/deleted since this target was
    // scheduled/dispatched. If it's not ready, the provider is never
    // called.
    const readinessResult = await this.readiness.evaluateReadiness(workspaceId, contentItem.publicId, channelAccount.publicId);
    if (!readinessResult.ready) {
      const reason = readinessResult.blockingReasons[0] ?? "NOT_READY";
      return { outcome: await this.failTarget(fence, `READINESS_${reason}`, `Execution-time readiness check failed: ${reason}.`, "permanent") };
    }

    // BLOG publishing content (Part I): resolved here, mechanically, from
    // this process's own ContentVersion fetch, and handed to the shared
    // renderer — the ONE place blogDraft -> HTML rendering rules live
    // (packages/shared/src/publishing/blog-publishing-content.ts). The
    // provider never queries Prisma and never sees ContentVersion's raw
    // body shape. Readiness already proved `blogPublishingContentAvailable`
    // moments ago; a null result here despite that is a genuine (rare)
    // race — treated as permanent rather than silently retrying forever,
    // since retrying an execution attempt does not by itself fix an
    // unresolvable blogDraft.
    let content: PublishingContentPayload | undefined;
    if (contentItem.contentType === "BLOG") {
      content = (await this.resolveBlogPublishingContentPayload(contentItem.currentVersionId)) ?? undefined;
      if (!content) {
        return { outcome: await this.failTarget(fence, "PUBLISHING_BLOG_CONTENT_UNRESOLVABLE", "The blog's publishing content could not be resolved at execution time.", "permanent") };
      }
    }

    let providerContext: PreparedExecution["providerContext"];
    try {
      providerContext = await this.resolver.resolveChannelContext(workspaceId, channelAccount.publicId);
    } catch (err) {
      if (err instanceof PublishingProviderNotConfiguredError) {
        return { outcome: await this.failTarget(fence, "PUBLISHING_PROVIDER_NOT_CONFIGURED", err.message, "permanent") };
      }
      throw err;
    }

    // A stable, per-attempt correlation/idempotency token — deterministic
    // for THIS attempt generation (retryCount doesn't change again until
    // a genuinely new retry), passed straight through to the provider so
    // a future real connector can reconcile a provider-succeeded-but-DB-
    // failed race before ever retrying (Part W). Never random — a
    // redelivered BullMQ attempt for the SAME generation (a transient
    // dispatch-layer redelivery, not a domain retry) produces the exact
    // same token.
    const operationToken = `publishing:${fence.targetPublicId}:attempt:${fence.generation}`;
    // Module 9 Phase 9.5 — the most recent checkpoint ANY earlier
    // attempt generation of this SAME target saved (target-scoped, not
    // attempt-scoped — mirrors WordPress's own reconciliation-marker
    // scoping exactly, and for the identical reason: a manual retry
    // mints a new operationToken/generation, but "does an in-progress
    // upload already exist" is a fact about the target, not the attempt).
    const checkpointResult = await this.loadPriorCheckpoint(fence.targetId, providerContext.channelType);
    if (checkpointResult.outcome === "unusable") {
      // A checkpoint row exists for this target but could not be safely
      // recovered. Blocking here — before any provider call — is the
      // whole point: falling through with `priorCheckpoint: undefined`
      // would look identical to "no checkpoint at all" to the provider,
      // which would then start a brand-new upload session, risking a
      // duplicate external video. This requires human intervention (a
      // key-configuration problem or genuine tampering), not a blind
      // automatic retry, so it is classified permanent.
      return {
        outcome: await this.failTarget(
          fence,
          "PUBLISHING_CHECKPOINT_UNRECOVERABLE",
          "A prior upload checkpoint exists for this target but could not be safely decrypted or validated; refusing to start a new upload to avoid creating a duplicate.",
          "permanent",
        ),
      };
    }
    const priorCheckpoint = checkpointResult.outcome === "valid" ? checkpointResult.detail : undefined;
    const publishInput: PublishingPublishInput = {
      contentType: contentItem.contentType,
      metadata: readinessResult.metadata,
      artifact: readinessResult.resolvedArtifact ?? undefined,
      content,
      operationToken,
      priorCheckpoint,
    };
    return { providerContext, publishInput, channelAccountPublicId: channelAccount.publicId, needsMediaReader: contentItem.contentType === "VIDEO" || publishInput.artifact !== undefined };
  }

  /**
   * Audit remediation (c) — liveness for an execution that is busy
   * inside one long provider call. A multi-minute YouTube/Instagram
   * upload writes no PublishAttempt row while it runs, so "no attempt row
   * in the staleness window" used to declare a healthy upload dead and
   * start a second one beside it. The heartbeat bumps the target's own
   * `updatedAt` (no new column, no extra history rows), which
   * `recoverInterruptedExecution` and the stale sweeper both read.
   *
   * It is fenced like every other write here, and it deliberately STOPS
   * when the engine aborts this execution (or, with no signal, after the
   * job type's maximum runtime): an execution that has been told to stop
   * and still has not finished within the staleness window must be
   * recoverable, not kept "alive" forever by its own timer.
   */
  private startHeartbeat(fence: ExecutionFence, signal: AbortSignal | undefined): () => void {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (signal?.aborted || Date.now() - startedAt > PUBLISHING_EXECUTE_V1_MANIFEST.maximumRuntime) {
        clearInterval(timer);
        return;
      }
      this.prisma.publicationTarget
        .updateMany({ where: { id: fence.targetId, status: "PUBLISHING", retryCount: fence.generation }, data: { updatedAt: new Date() } })
        .catch((err: unknown) => this.logger.warn({ err, publicationTargetPublicId: fence.targetPublicId }, "publish execution heartbeat write failed"));
    }, PUBLISHING_EXECUTION_HEARTBEAT_INTERVAL_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  /**
   * Audit remediation — records a publish that has ALREADY happened
   * externally. Retries the (fenced) write a few times across a transient
   * database fault; if it still cannot be written, the outcome is
   * permanent and the target is left PUBLISHING for the stale sweeper —
   * never retryable, which would send the same content out again. The
   * providers' own checkpoint/operation-token reconciliation is what
   * protects the later manual retry.
   */
  private async recordPublished(fence: ExecutionFence, result: PublishingPublishResult): Promise<PublishingExecutionOutcome> {
    const success: PublishingExecutionOutcome = { kind: "success", externalContentId: result.externalContentId, externalUrl: result.externalUrl };
    let lastError: unknown;
    for (let attempt = 1; attempt <= COMPLETION_WRITE_ATTEMPTS; attempt += 1) {
      try {
        const written = await this.completeTarget(fence, result);
        if (written === "superseded") {
          this.logger.error(
            { publicationTargetPublicId: fence.targetPublicId, generation: fence.generation, externalContentId: result.externalContentId },
            "a superseded publish execution finished externally — its result was NOT recorded because another execution now owns the target; check the channel for a duplicate",
          );
        } else if (written === "recovered") {
          this.logger.warn({ publicationTargetPublicId: fence.targetPublicId, externalContentId: result.externalContentId }, "a publish execution that had been declared interrupted finished successfully — target recorded PUBLISHED");
        }
        return success;
      } catch (err) {
        lastError = err;
        if (attempt < COMPLETION_WRITE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, COMPLETION_WRITE_RETRY_DELAY_MS));
      }
    }
    this.logger.error(
      { err: lastError, publicationTargetPublicId: fence.targetPublicId, externalContentId: result.externalContentId, externalUrl: result.externalUrl ?? null },
      "the content was published externally but the result could not be recorded — NOT retrying, to avoid a duplicate post",
    );
    return { kind: "permanent", errorCode: PUBLISHING_COMPLETION_WRITE_FAILED, message: "The content was published but the result could not be recorded." };
  }

  /**
   * Module 9 Phase 9.4 — this process's own mechanical ContentVersion
   * fetch for BLOG execution, mirroring PublishingReadinessService's own
   * identically-shaped helper. Never mutates the source ContentVersion;
   * never re-implements the blogDraft -> HTML rules themselves.
   */
  private async resolveBlogPublishingContentPayload(currentVersionId: string | null): Promise<PublishingContentPayload | null> {
    if (!currentVersionId) return null;
    const version = await this.prisma.contentVersion.findFirst({ where: { id: currentVersionId }, select: { body: true } });
    if (!version) return null;
    return resolveBlogPublishingContent(extractBlogDraft(version.body));
  }

  /**
   * Module 9 Phase 9.5 (pre-merge security correction) — reads the most
   * recent checkpoint any earlier attempt of this target saved (see
   * `saveCheckpoint`'s own doc comment for the exact row shape this
   * looks for), decrypting it through the same worker-local crypto
   * boundary `ChannelCredential` refresh already uses.
   *
   * Returns `{ outcome: "none" }` on a target's first-ever attempt, or
   * for a provider that never checkpoints (WordPress) — no row at all.
   * Returns `{ outcome: "unusable" }` for EVERY other failure mode —
   * not our own envelope shape, an unsupported/rotated key version,
   * tampered ciphertext, or a decrypted payload that doesn't structurally
   * match a real checkpoint — deliberately without leaking which one
   * (never a raw crypto-library error, never distinguishing "wrong key"
   * from "tampered" in what's returned/persisted). The caller MUST treat
   * "unusable" as a hard, blocking failure — see `execute()`.
   */
  private async loadPriorCheckpoint(targetId: string, channelType: PublishingChannelType): Promise<CheckpointLoadResult> {
    const validate = CHECKPOINT_VALIDATORS[channelType];
    if (!validate) return { outcome: "none" }; // WordPress (and any future non-checkpointing channel) never checkpoints.

    const row = await this.prisma.publishAttempt.findFirst({
      where: { publicationTargetId: targetId, fromStatus: "PUBLISHING", toStatus: "PUBLISHING" },
      orderBy: { occurredAt: "desc" },
      select: { detail: true, occurredAt: true },
    });
    if (row?.detail === undefined || row?.detail === null) return { outcome: "none" };

    // Audit remediation: the newest row is the "cleared" marker — the
    // external publish every earlier checkpoint guarded is known not to
    // have happened (a definite provider rejection, or an operator's
    // "confirm not published"). Start fresh. See
    // PUBLISHING_CHECKPOINT_CLEARED_TYPE's own doc comment.
    if (typeof row.detail === "object" && !Array.isArray(row.detail) && (row.detail as Record<string, unknown>).checkpointType === PUBLISHING_CHECKPOINT_CLEARED_TYPE) return { outcome: "none" };
    // `occurredAt` has millisecond resolution, so a checkpoint and the
    // marker that clears it can carry the same timestamp and the query
    // above may have returned either. A marker is only ever written
    // AFTER the checkpoint it clears (the reverse order would need a
    // whole new execution inside one millisecond), so on a tie the
    // marker wins.
    const clearedAtSameInstant = await this.prisma.publishAttempt.count({
      where: { publicationTargetId: targetId, fromStatus: "PUBLISHING", toStatus: "PUBLISHING", occurredAt: row.occurredAt, detail: { path: ["checkpointType"], equals: PUBLISHING_CHECKPOINT_CLEARED_TYPE } },
    });
    if (clearedAtSameInstant > 0) return { outcome: "none" };

    if (!isEncryptedCheckpointEnvelope(row.detail) || row.detail.checkpointType !== CHECKPOINT_TYPES[channelType]) return { outcome: "unusable" };

    let decrypted: Record<string, unknown>;
    try {
      decrypted = this.crypto.decrypt(row.detail.encrypted);
    } catch (err) {
      if (err instanceof PublishingCredentialDecryptionError || err instanceof PublishingCredentialConfigurationError) {
        return { outcome: "unusable" };
      }
      throw err;
    }

    if (!validate(decrypted)) return { outcome: "unusable" };
    return { outcome: "valid", detail: decrypted };
  }

  /**
   * Module 9 Phase 9.5 (pre-merge security correction) — encrypts the
   * provider-supplied checkpoint bag (AES-256-GCM, via the SAME shared
   * primitive/worker-local key boundary `ChannelCredential` refresh
   * already uses — `@myev/shared` itself never reads env/config) and
   * persists only the resulting `{checkpointType, encrypted}` envelope.
   * `uploadSessionUri` never touches the database in plaintext.
   *
   * Otherwise unchanged from Phase 9.5: still its own `PublishAttempt`
   * row, deliberately WITHOUT going through
   * `assertPublicationTargetTransition`/updating `PublicationTarget.status`
   * at all — a checkpoint is not a lifecycle transition (the target stays
   * PUBLISHING throughout), it is additional audit-trail state within one
   * still-in-progress attempt. `fromStatus === toStatus === "PUBLISHING"`
   * is the one, deliberate marker `loadPriorCheckpoint()` looks for.
   */
  private async saveCheckpoint(fence: ExecutionFence, channelType: PublishingChannelType, detail: Record<string, unknown>): Promise<void> {
    const checkpointType = CHECKPOINT_TYPES[channelType];
    if (!checkpointType) return; // A channel with no checkpoint convention (WordPress) calling this would be a provider bug, not a reason to persist an unclassified envelope.
    const envelope: EncryptedCheckpointEnvelope = { checkpointType, encrypted: this.crypto.encrypt(detail) };
    await this.writeCheckpointRow(fence, envelope as unknown as Prisma.InputJsonValue);
  }

  /** Audit remediation — the worker half of `PublishingExecutionCallbacks.clearCheckpoint`: appends the plain "cleared" marker `loadPriorCheckpoint()` treats as "no checkpoint". */
  private async clearCheckpoint(fence: ExecutionFence, channelType: PublishingChannelType): Promise<void> {
    if (!CHECKPOINT_TYPES[channelType]) return;
    await this.writeCheckpointRow(fence, { checkpointType: PUBLISHING_CHECKPOINT_CLEARED_TYPE, reason: "provider_definite_rejection" });
  }

  /**
   * Audit remediation — checkpoint rows are target-scoped and "newest
   * wins", so a superseded execution still writing them would corrupt
   * what the execution that replaced it resumes from. The fenced touch
   * (which doubles as a heartbeat) makes the write conditional on this
   * execution still owning the target; losing it throws, which is also
   * what stops the superseded provider call — before its next step, e.g.
   * before Facebook's non-idempotent post.
   */
  private async writeCheckpointRow(fence: ExecutionFence, detail: Prisma.InputJsonValue): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const owned = await tx.publicationTarget.updateMany({ where: { id: fence.targetId, status: "PUBLISHING", retryCount: fence.generation }, data: { updatedAt: new Date() } });
      if (owned.count !== 1) throw new PublishingProviderPermanentError(PUBLISHING_EXECUTION_SUPERSEDED, SUPERSEDED_MESSAGE);
      await tx.publishAttempt.create({ data: { publicationTargetId: fence.targetId, fromStatus: "PUBLISHING", toStatus: "PUBLISHING", detail } });
    });
  }

  /**
   * PUBLISHING -> PUBLISHED, with the provider's own (already-safe,
   * no-secrets) result summary recorded on the PublishAttempt row.
   *
   * Audit remediation — fenced (see `ExecutionFence`); this used to be an
   * unconditional update by id. Three outcomes:
   *  - "completed": this execution still owned the target.
   *  - "recovered": the stale sweeper had already declared THIS execution
   *    interrupted (FAILED / PUBLISHING_EXECUTION_INTERRUPTED, same
   *    generation, nobody has retried yet) but it did finish. The post
   *    exists, so the truthful state is PUBLISHED — leaving it FAILED
   *    "safe to retry" would invite a duplicate. Still a conditional
   *    write: a retry that claims the target first wins.
   *  - "superseded": another generation owns the target, or it was
   *    cancelled. Nothing is written.
   */
  private async completeTarget(fence: ExecutionFence, result: PublishingPublishResult): Promise<"completed" | "recovered" | "superseded"> {
    return this.prisma.$transaction(async (tx) => {
      const published = { status: "PUBLISHED" as const, publishedAt: new Date(), externalContentId: result.externalContentId, externalUrl: result.externalUrl ?? null };
      const detail = { externalContentId: result.externalContentId, externalUrl: result.externalUrl ?? null };

      const completed = await tx.publicationTarget.updateMany({ where: { id: fence.targetId, status: "PUBLISHING", retryCount: fence.generation }, data: published });
      if (completed.count === 1) {
        await tx.publishAttempt.create({ data: { publicationTargetId: fence.targetId, fromStatus: "PUBLISHING", toStatus: "PUBLISHED", detail: detail as Prisma.InputJsonValue } });
        return "completed";
      }

      const recovered = await tx.publicationTarget.updateMany({
        where: { id: fence.targetId, status: "FAILED", retryCount: fence.generation, lastErrorCode: PUBLISHING_EXECUTION_INTERRUPTED },
        data: { ...published, lastErrorCode: null, lastErrorMessageSafe: null },
      });
      if (recovered.count === 1) {
        await tx.publishAttempt.create({
          data: { publicationTargetId: fence.targetId, fromStatus: "FAILED", toStatus: "PUBLISHED", detail: { ...detail, reason: "interrupted_execution_completed" } as Prisma.InputJsonValue },
        });
        return "recovered";
      }
      return "superseded";
    });
  }

  /**
   * PUBLISHING -> FAILED. `errorCode`/`message` are always our own
   * curated strings (a shared domain-error code, a provider's own typed
   * errorCode, or one of this class's own fixed literals) — never a raw
   * caught exception's `.message`/`.stack`, so no provider secret or
   * internal detail can ever reach `PublicationTarget.lastErrorMessageSafe`
   * or the PublishAttempt's `detail` JSON.
   */
  /**
   * Module 9 Phase 9.4 — deliberately does NOT mutate
   * `PublishingChannelAccount.connectionStatus` here, even for a
   * WordPress-reported WORDPRESS_UNAUTHORIZED/WORDPRESS_FORBIDDEN
   * permanent failure (Part R: "do not mutate connection status on every
   * transient failure... if an explicit account-health updater service
   * is needed, keep it focused and tested"). No such updater exists yet
   * — building one hastily here would risk exactly the "worker invents
   * connection lifecycle changes outside shared rules" pitfall Part R
   * itself warns against. `PublicationTarget.lastErrorCode`/
   * `lastErrorMessageSafe` already surface the failure for a human/future
   * dedicated service to act on; a target's own repeated permanent
   * failures never, by themselves, revoke or otherwise change the
   * channel account's connection state. Deferred, not forgotten.
   */
  private async failTarget(fence: ExecutionFence, errorCode: string, message: string, classification: "retryable" | "permanent"): Promise<PublishingExecutionOutcome> {
    // Audit remediation — fenced (see `ExecutionFence`); this used to be
    // an unconditional update by id, so a stale execution failing late
    // overwrote a newer execution's PUBLISHED with FAILED.
    const written = await this.prisma.$transaction(async (tx) => {
      const failed = await tx.publicationTarget.updateMany({
        where: { id: fence.targetId, status: "PUBLISHING", retryCount: fence.generation },
        data: { status: "FAILED", lastErrorCode: errorCode, lastErrorMessageSafe: message },
      });
      if (failed.count !== 1) return false;
      await tx.publishAttempt.create({
        data: { publicationTargetId: fence.targetId, fromStatus: "PUBLISHING", toStatus: "FAILED", detail: { errorCode, classification } as Prisma.InputJsonValue },
      });
      return true;
    });
    if (!written) {
      // Not this execution's target any more. Permanent, so the job that
      // drove this superseded execution is not retried on top of the
      // execution that replaced it.
      this.logger.warn({ publicationTargetPublicId: fence.targetPublicId, generation: fence.generation, errorCode }, "a superseded publish execution failed — its outcome was discarded");
      return { kind: "permanent", errorCode: PUBLISHING_EXECUTION_SUPERSEDED, message: SUPERSEDED_MESSAGE };
    }
    return { kind: classification, errorCode, message };
  }

  /** Returns false (writing nothing) when the target was no longer in `fromStatus` at `generation` — i.e. another execution won the claim. */
  private async recordTransition(targetId: string, fromStatus: PublicationTargetStatus, generation: number, toStatus: "PUBLISHING", detail: Record<string, unknown>): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.publicationTarget.updateMany({ where: { id: targetId, status: fromStatus, retryCount: generation }, data: { status: toStatus } });
      if (claimed.count !== 1) return false;
      await tx.publishAttempt.create({ data: { publicationTargetId: targetId, fromStatus, toStatus, detail: detail as Prisma.InputJsonValue } });
      return true;
    });
  }

  /**
   * Audit remediation — shared by `execute()`'s re-entry path and
   * PublishingStaleTargetSweeper. Decides whether a PUBLISHING target's
   * earlier execution is dead and, if so, moves it PUBLISHING -> FAILED
   * with a curated, retryable error.
   *
   * "Alive" is either signal inside the staleness window: the running
   * execution's heartbeat on the target's own `updatedAt` (see
   * `startHeartbeat` — a long upload writes no PublishAttempt row), or
   * any PublishAttempt row (a transition or a provider checkpoint). The
   * FAILED write repeats the `updatedAt` condition, so a heartbeat that
   * lands between the read and the write keeps the execution alive
   * rather than being overwritten.
   */
  async recoverInterruptedExecution(targetId: string, now: Date): Promise<"recovered" | "in_progress" | "lost_race"> {
    const cutoff = new Date(now.getTime() - PUBLISHING_EXECUTION_STALE_AFTER_MS);
    const current = await this.prisma.publicationTarget.findUnique({ where: { id: targetId }, select: { status: true, updatedAt: true } });
    if (!current || current.status !== "PUBLISHING") return "lost_race";
    if (current.updatedAt > cutoff) return "in_progress";
    const lastActivity = await this.prisma.publishAttempt.findFirst({ where: { publicationTargetId: targetId }, orderBy: { occurredAt: "desc" }, select: { occurredAt: true } });
    if (lastActivity && lastActivity.occurredAt > cutoff) return "in_progress";

    const recovered = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.publicationTarget.updateMany({
        where: { id: targetId, status: "PUBLISHING", updatedAt: { lte: cutoff } },
        data: { status: "FAILED", lastErrorCode: PUBLISHING_EXECUTION_INTERRUPTED, lastErrorMessageSafe: "The previous publishing attempt was interrupted before it finished. It is safe to retry." },
      });
      if (claimed.count !== 1) return false;
      await tx.publishAttempt.create({
        data: { publicationTargetId: targetId, fromStatus: "PUBLISHING", toStatus: "FAILED", detail: { errorCode: PUBLISHING_EXECUTION_INTERRUPTED, classification: "retryable" } as Prisma.InputJsonValue },
      });
      return true;
    });
    if (recovered) return "recovered";
    // Lost the guarded write: either a heartbeat landed (still running)
    // or someone else moved the target on.
    const after = await this.prisma.publicationTarget.findUnique({ where: { id: targetId }, select: { status: true } });
    return after?.status === "PUBLISHING" ? "in_progress" : "lost_race";
  }
}
