import { Inject, Injectable } from "@nestjs/common";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import {
  AIProviderError,
  AIProviderErrorCode,
  AI_EXECUTE_V1_MANIFEST,
  AgentExecutionResolutionError,
  PermanentProcessorError,
  hardenAgentContext,
  resolveAgentExecution,
  withUntrustedContextNotice,
  type AgentContext,
  type AgentDefinition,
  type AgentRegistry,
  type AIProviderRegistry,
  type AIRequest,
  type AiExecuteV1Payload,
  type AiExecuteV1Result,
  type GenerationDefaults,
  type ProcessorContext,
  type ProcessorHandler,
} from "@myev/shared";
import { plainToInstance } from "class-transformer";
import type { AiJobStatus, Prisma } from "../../../../api/generated/prisma";
import { AGENT_REGISTRY } from "../../ai-provider/agent-registry.module";
import { AI_PROVIDER_REGISTRY } from "../../ai-provider/ai-provider-registry.module";
import { assertJobWorkspaceBinding, PrismaService } from "@myev/worker-core";

const KNOWLEDGE_PACK_INCLUDE = {
  knowledgeSources: true,
  promptTemplates: true,
  seoRules: true,
  brandGuidelines: true,
  keywordSets: true,
  competitors: true,
} satisfies Prisma.KnowledgePackInclude;

const TERMINAL_STATUSES: AiJobStatus[] = ["COMPLETED", "FAILED", "TIMED_OUT"];

// Module 7 Phase 7.7 closure — the six Video Automation agents, and the
// id the deterministic Video-agent fixture provider registers under
// (staging/UAT only — see the override in `handle` and
// ai-provider-client-factory.ts).
const VIDEO_UAT_FIXTURE_PROVIDER_ID = "video-uat-fixture";
const VIDEO_UAT_FIXTURE_AGENTS = new Set([
  "video-brief-agent",
  "video-script-agent",
  "video-scene-planner-agent",
  "video-seo-metadata-agent",
  "thumbnail-concept-agent",
  "video-recommendations-agent",
]);

/**
 * Module 3 Phase 3.3 — the generic durable AI execution processor. This
 * IS the worker-process counterpart to AgentExecutorService's own
 * pipeline (resolve agent -> resolve/gate Knowledge Pack -> build
 * context -> resolve provider -> execute -> normalize -> persist) —
 * apps/worker cannot import apps/api's compiled AgentExecutorService
 * (separate NestJS processes; Module 1F's own firm apps/api-never-
 * executes / apps/worker-only-executes boundary), so this re-implements
 * the same logical steps using the identical packages/shared building
 * blocks (AgentRegistry, AIProviderRegistry, AIRequest/AIResponse) rather
 * than a shortcut that skips validation/context-building/normalization.
 * See ai-provider-registry.module.ts's own doc comment for the full
 * rationale.
 *
 * Never creates an ai_jobs row — only ever advances an EXISTING one
 * (created by AiJobSubmissionService before this job was even enqueued).
 * A retried BackgroundJob therefore always operates on the same AiJob
 * identity by construction, never a new one.
 */
@Injectable()
export class AiExecuteProcessor {
  constructor(
    @Inject(AGENT_REGISTRY) private readonly agentRegistry: AgentRegistry,
    @Inject(AI_PROVIDER_REGISTRY) private readonly providerRegistry: AIProviderRegistry,
    private readonly prisma: PrismaService,
    @InjectPinoLogger(AiExecuteProcessor.name) private readonly logger: PinoLogger,
  ) {}

  readonly handle: ProcessorHandler<AiExecuteV1Payload, AiExecuteV1Result> = async (
    payload: AiExecuteV1Payload,
    context: ProcessorContext,
  ): Promise<AiExecuteV1Result> => {
    const job = await this.prisma.aiJob.findFirst({ where: { publicId: payload.aiJobPublicId } });
    if (!job) {
      // Data-integrity condition, not a transient one — no retry will
      // ever make a nonexistent ai_jobs row appear.
      throw new PermanentProcessorError("AI_JOB_NOT_FOUND", "Referenced AI Job does not exist.");
    }

    // Idempotent no-op for a duplicate/redelivered execution attempt
    // (at-least-once redelivery, crash-recovery re-drive, or a second
    // concurrent worker) — the job already reached a terminal state, so
    // there is nothing left to do. Covers "one durable submission = one
    // AiJob, retries operate on the same identity" without ever risking
    // a double-execution.
    if (TERMINAL_STATUSES.includes(job.status)) {
      return { aiJobPublicId: job.publicId };
    }

    // Audit remediation (tenant binding): the payload only names an AiJob
    // by public id, and everything below runs with THAT row's workspace
    // (its Knowledge Pack, its provider spend). Prove the row belongs to
    // the workspace this BackgroundJob was created for first — see
    // assertJobWorkspaceBinding. Nothing is written to the row: it is
    // not this job's to fail.
    await assertJobWorkspaceBinding(this.prisma, context.jobId, job.workspaceId);

    // Audit remediation: every status write in this handler is
    // conditional. Before the claim below, "still in the non-terminal
    // status that was just read" (never overwriting a result another
    // delivery has recorded since); after it, the stricter `fence`.
    const unclaimed: Prisma.AiJobWhereInput = { id: job.id, status: job.status };

    const definition = this.agentRegistry.has(job.agentName, job.agentVersion) ? this.agentRegistry.resolve(job.agentName, job.agentVersion) : undefined;
    if (!definition) {
      await this.terminal(unclaimed, job.publicId, "FAILED", "AI_AGENT_NOT_FOUND", "No agent is registered under the given identifier/version.");
      throw new PermanentProcessorError("AI_AGENT_NOT_FOUND", "No agent is registered under the given identifier/version.");
    }

    // Module 7 Phase 7.7 closure — staging/UAT ONLY. When the deterministic
    // Video-agent fixture provider is present in the registry (it is
    // registered ONLY under `env !== "production"` AND an explicit
    // VIDEO_UAT_FIXTURE_PROVIDER=true opt-in — see
    // ai-provider-client-factory.ts), route the six Video Automation
    // agents to it so a full Video pipeline can reach a valid pre-render
    // state for the mandatory real-Remotion-render staging UAT without any
    // external AI keys. Every other agent (Blog, Research, …) is
    // untouched: it keeps its own providerPreference and still fails
    // PROVIDER_NOT_CONFIGURED when unconfigured. A no-op in every normal
    // environment (the provider id is simply absent).
    const executionDefinition =
      VIDEO_UAT_FIXTURE_AGENTS.has(definition.identifier) && this.providerRegistry.has(VIDEO_UAT_FIXTURE_PROVIDER_ID)
        ? { ...definition, providerPreference: { ...definition.providerPreference, provider: VIDEO_UAT_FIXTURE_PROVIDER_ID } }
        : definition;

    // Module 3 Phase 3.5 — resolve provider/model/generation-settings
    // BEFORE the atomic RUNNING claim below, deliberately: this only
    // needs `definition` (no DB access), same as the agent-lookup check
    // above it, and an unconfigured provider is a permanent, definition-
    // level condition — never worth claiming into RUNNING first. Closes
    // a real bug: previously `providerRegistry.resolve()` ran unguarded
    // AFTER the atomic claim, so an unconfigured provider threw
    // uncaught, leaving the row stuck RUNNING forever (the next
    // redelivery's own claim step sees `status !== "QUEUED"` and
    // silently no-ops, reporting false BullMQ success).
    let resolved;
    try {
      resolved = resolveAgentExecution(executionDefinition, this.providerRegistry);
    } catch (err) {
      if (err instanceof AgentExecutionResolutionError) {
        await this.terminal(unclaimed, job.publicId, "FAILED", err.failure.code, err.failure.messageSafe);
        throw new PermanentProcessorError(err.failure.code, err.failure.messageSafe);
      }
      throw err;
    }

    // Atomic, fenced pickup: only proceed if this row is still QUEUED.
    // Guards against two overlapping executions of the identical AiJob
    // (a concurrent redelivery racing a still-in-flight attempt) — the
    // loser observes count === 0 and treats it as an already-handled
    // no-op rather than executing a second time.
    //
    // Audit remediation: the claim also pins `startedAt` to a known
    // value. RUNNING + this BackgroundJob's id + that `startedAt` is the
    // identity of THIS execution, and every later write is fenced on it
    // (`fence`, below).
    let startedAt = job.startedAt ?? new Date();
    const claimed = await this.prisma.aiJob.updateMany({
      where: { id: job.id, status: "QUEUED" },
      data: { status: "RUNNING", startedAt, backgroundJobId: context.jobId },
    });
    if (claimed.count === 0) {
      // Audit remediation: the row is no longer QUEUED. If it is RUNNING
      // under THIS SAME BackgroundJob, this delivery is a retry of an
      // earlier attempt that never reached a terminal write (worker crash
      // recovered by the reconciler, or the engine-side timeout) — the
      // BackgroundJob engine only re-delivers once it considers that
      // attempt over. Returning success here (the old behaviour) reported
      // the BackgroundJob COMPLETED while the AiJob stayed RUNNING
      // forever. Re-claim it instead and execute again. A RUNNING row
      // owned by a DIFFERENT BackgroundJob, or an already-terminal row,
      // is still a genuine "someone else has it" no-op.
      // The fresh `startedAt` is what takes ownership away from that
      // earlier attempt, should its handler still be running.
      startedAt = new Date();
      const reclaimed = await this.prisma.aiJob.updateMany({
        where: { id: job.id, status: "RUNNING", backgroundJobId: context.jobId },
        data: { startedAt },
      });
      if (reclaimed.count === 0) {
        this.logger.info({ aiJobId: job.publicId, backgroundJobId: context.jobId }, "ai.execute.v1: AiJob already claimed by a concurrent attempt — skipping");
        return { aiJobPublicId: job.publicId };
      }
      this.logger.warn({ aiJobId: job.publicId, backgroundJobId: context.jobId }, "ai.execute.v1: re-claiming an AiJob left RUNNING by an interrupted earlier attempt");
    }

    // Audit remediation: the completion, re-queue and terminal writes
    // below used to be unconditional updates by id. An attempt that had
    // been replaced (the re-claim above — e.g. after the engine-side
    // timeout, while its provider call was still in flight) could then
    // finish late and overwrite its successor: a COMPLETED result
    // replaced by a stale FAILED/TIMED_OUT, or a RUNNING retry flipped
    // back to QUEUED. A write that no longer matches is dropped and
    // logged, never forced.
    const fence: Prisma.AiJobWhereInput = { id: job.id, status: "RUNNING", backgroundJobId: context.jobId, startedAt };

    await this.recordStep(job.id, "knowledge_pack_resolution", "RUNNING");

    const pack = await this.prisma.knowledgePack.findFirst({
      where: { id: job.knowledgePackId, workspaceId: job.workspaceId, deletedAt: null },
      include: KNOWLEDGE_PACK_INCLUDE,
    });
    if (!pack) {
      await this.recordStep(job.id, "knowledge_pack_resolution", "FAILED");
      await this.terminal(fence, job.publicId, "FAILED", "AI_JOB_KNOWLEDGE_PACK_NOT_FOUND", "The referenced Knowledge Pack version no longer exists.");
      throw new PermanentProcessorError("AI_JOB_KNOWLEDGE_PACK_NOT_FOUND", "The referenced Knowledge Pack version no longer exists.");
    }
    if (pack.status !== "ACTIVE") {
      await this.recordStep(job.id, "knowledge_pack_resolution", "FAILED");
      await this.terminal(fence, job.publicId, "FAILED", "AI_JOB_KNOWLEDGE_PACK_NOT_ACTIVE", `Knowledge Pack is "${pack.status}", not ACTIVE — an agent cannot execute against it.`);
      throw new PermanentProcessorError("AI_JOB_KNOWLEDGE_PACK_NOT_ACTIVE", `Knowledge Pack is "${pack.status}", not ACTIVE.`);
    }
    await this.recordStep(job.id, "knowledge_pack_resolution", "COMPLETED");

    const aiContext: AgentContext = {
      workspaceId: pack.workspaceId,
      knowledgePackVersionId: pack.publicId,
      industryProfile: pack.industryProfile as Record<string, unknown>,
      publishingStrategy: pack.publishingStrategy as Record<string, unknown>,
      trustedSources: pack.knowledgeSources.map((s) => ({ sourceType: s.sourceType, url: s.url })),
      promptTemplates: pack.promptTemplates.map((t) => ({ contentType: t.contentType, promptBody: t.promptBody, versionNumber: t.versionNumber })),
      seoRules: pack.seoRules.map((r) => ({
        primaryKeywords: r.primaryKeywords,
        secondaryKeywords: r.secondaryKeywords,
        internalLinkingPolicy: r.internalLinkingPolicy,
        schemaPreferences: r.schemaPreferences,
      })),
      brandGuidelines: pack.brandGuidelines.map((b) => ({ toneOfVoice: b.toneOfVoice, terminology: b.terminology, ctaRules: b.ctaRules })),
      keywords: pack.keywordSets.map((k) => ({ name: k.name, keywords: k.keywords })),
      competitors: pack.competitors.map((c) => ({ domain: c.domain, notes: c.notes })),
    };

    const provider = resolved.provider;
    // Input was already class-validator-validated once, at submission
    // time (AiJobSubmissionService), before this row was ever created —
    // transform only here, not re-validate a value this process itself
    // never received from an external caller.
    const inputInstance = plainToInstance(definition.inputSchema, job.inputPayload as Record<string, unknown>);

    await this.recordStep(job.id, "provider_execution", "RUNNING");

    // Audit remediation: Knowledge Pack content is workspace-authored and
    // is interpolated into prompts — bound it and mark it as reference
    // data (see @myev/shared agent-context-hardening).
    const built = definition.buildPrompt(inputInstance, hardenAgentContext(aiContext));
    const prompt = built.prompt;
    const systemInstructions = withUntrustedContextNotice(built.systemInstructions);
    const aiRequest: AIRequest = {
      workspaceId: job.workspaceId,
      agentName: definition.identifier,
      prompt,
      systemInstructions,
      knowledgePackReference: aiContext.knowledgePackVersionId,
      ...(definition.outputSchema ? { outputFormat: "json" as const, structuredOutputSchema: definition.outputSchema } : {}),
      // Explicit values here win over the resolved provider's own
      // configured ModelConfig.defaults (Phase 3.1's own
      // resolveGenerationSettings, applied inside each adapter) — an
      // unset field stays unset, so a provider's own default still
      // applies when this agent declares no preference.
      temperature: resolved.generationSettings.temperature,
      maxTokens: resolved.generationSettings.maxTokens,
      timeoutMs: resolved.generationSettings.timeoutMs ?? definition.timeoutMs,
      correlationId: context.correlationId,
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), definition.timeoutMs);
    // Audit remediation: also stop the provider call when the ENGINE
    // aborts this execution (its own timeout) — it has already given up
    // on this attempt and may be about to start the next one.
    const onEngineAbort = (): void => controller.abort();
    if (context.signal?.aborted) controller.abort();
    else context.signal?.addEventListener("abort", onEngineAbort, { once: true });
    try {
      const response = await provider.execute(aiRequest, controller.signal);
      clearTimeout(timeout);

      const finalOutput = this.applyPostProcessing(definition, job.publicId, response.output, inputInstance);

      await this.recordStep(job.id, "provider_execution", "COMPLETED");
      const completed = await this.prisma.aiJob.updateMany({
        where: fence,
        data: {
          status: "COMPLETED",
          outputPayload: (typeof finalOutput === "string" ? { text: finalOutput } : finalOutput) as Prisma.InputJsonValue,
          providerUsed: response.provider,
          modelUsed: response.model,
          tokenUsage: response.usage as unknown as Prisma.InputJsonValue,
          generationSettings: resolved.generationSettings as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
      });
      if (completed.count !== 1) {
        this.logger.warn({ aiJobId: job.publicId, backgroundJobId: context.jobId, attempt: context.attempt }, "ai.execute.v1: this attempt no longer owns the AiJob — its output was discarded");
        return { aiJobPublicId: job.publicId };
      }

      this.logger.info({ aiJobId: job.publicId, backgroundJobId: context.jobId, attempt: context.attempt }, "ai.execute.v1: AiJob completed");
      return { aiJobPublicId: job.publicId };
    } catch (err) {
      clearTimeout(timeout);
      const providerError =
        err instanceof AIProviderError
          ? err
          : new AIProviderError(
              controller.signal.aborted ? AIProviderErrorCode.TIMEOUT : AIProviderErrorCode.UNKNOWN,
              "Agent execution failed.",
              definition.providerPreference.provider,
            );

      const maxAttempts = AI_EXECUTE_V1_MANIFEST.defaultRetryPolicy?.maxAttempts ?? 1;
      const isLastAttempt = context.attempt >= maxAttempts;

      if (providerError.retryable && !isLastAttempt) {
        // Retry boundary (Part 7/8 of this phase's own spec): classify
        // only, never retry here — Module 1F's own retry engine
        // (BullMqWorkerManager) owns scheduling the next attempt. Revert
        // to QUEUED (not a terminal status) so a caller polling GET
        // never sees a false permanent failure while a retry is still
        // pending — the ONLY approved AiJob states are used; no new
        // "RETRYING" status is invented.
        await this.recordStep(job.id, "provider_execution", "FAILED");
        const requeued = await this.prisma.aiJob.updateMany({
          where: fence,
          data: { status: "QUEUED", errorCode: providerError.code, errorMessageSafe: providerError.messageSafe },
        });
        if (requeued.count !== 1) {
          this.logger.warn({ aiJobId: job.publicId, backgroundJobId: context.jobId, attempt: context.attempt }, "ai.execute.v1: this attempt no longer owns the AiJob — not re-queued");
        }
        this.logger.warn(
          { aiJobId: job.publicId, backgroundJobId: context.jobId, attempt: context.attempt, code: providerError.code },
          "ai.execute.v1: transient provider failure — reverted to QUEUED for retry",
        );
        // Plain Error, deliberately not PermanentProcessorError — lets
        // BullMqWorkerManager's own transient-failure branch schedule the
        // retry per AI_EXECUTE_V1_MANIFEST.defaultRetryPolicy.
        throw new Error(providerError.messageSafe);
      }

      const terminalStatus: AiJobStatus = providerError.code === AIProviderErrorCode.TIMEOUT ? "TIMED_OUT" : "FAILED";
      await this.recordStep(job.id, "provider_execution", terminalStatus);
      await this.terminal(fence, job.publicId, terminalStatus, providerError.code, providerError.messageSafe, resolved.generationSettings);
      throw new PermanentProcessorError(providerError.code, providerError.messageSafe);
    } finally {
      context.signal?.removeEventListener("abort", onEngineAbort);
    }
  };

  /**
   * Module 4 Phase 4.2 — invokes AgentDefinition.postProcessOutput when
   * defined, on a successful response's output only. A hook that throws
   * never fails the job (FR-RES-004's own "deduplication failure does
   * not block the job" generalized to any future post-processing hook):
   * the AI generation itself already succeeded, so the unprocessed
   * output is persisted instead.
   */
  private applyPostProcessing(definition: AgentDefinition, aiJobPublicId: string, output: string | Record<string, unknown>, input: object): string | Record<string, unknown> {
    if (!definition.postProcessOutput || typeof output !== "object") {
      return output;
    }
    try {
      return definition.postProcessOutput(output, input) as Record<string, unknown>;
    } catch (err) {
      this.logger.warn({ aiJobId: aiJobPublicId, agentIdentifier: definition.identifier, err: err instanceof Error ? err.message : String(err) }, "ai.execute.v1: postProcessOutput failed — persisting unprocessed output");
      return output;
    }
  }

  /** `generationSettings` is omitted for a definition/resolution-level failure (unknown agent, unconfigured provider, missing Knowledge Pack) — no provider call was ever attempted, so there is nothing resolved to record. */
  private async terminal(where: Prisma.AiJobWhereInput, aiJobPublicId: string, status: AiJobStatus, errorCode: string, errorMessageSafe: string, generationSettings?: GenerationDefaults): Promise<void> {
    const written = await this.prisma.aiJob.updateMany({
      where,
      data: { status, errorCode, errorMessageSafe, completedAt: new Date(), ...(generationSettings ? { generationSettings: generationSettings as Prisma.InputJsonValue } : {}) },
    });
    if (written.count !== 1) {
      this.logger.warn({ aiJobId: aiJobPublicId, status, errorCode }, "ai.execute.v1: terminal write dropped — the AiJob is no longer in the state this attempt owned");
    }
  }

  private async recordStep(aiJobId: string, stepName: string, stepStatus: AiJobStatus): Promise<void> {
    const terminal: AiJobStatus[] = ["COMPLETED", "FAILED", "TIMED_OUT"];
    if (!terminal.includes(stepStatus)) {
      await this.prisma.aiJobStep.create({ data: { aiJobId, stepName, stepStatus, startedAt: new Date() } });
      return;
    }
    const existing = await this.prisma.aiJobStep.findFirst({ where: { aiJobId, stepName }, orderBy: { startedAt: "desc" } });
    if (existing) {
      await this.prisma.aiJobStep.update({ where: { id: existing.id }, data: { stepStatus, completedAt: new Date() } });
    } else {
      await this.prisma.aiJobStep.create({ data: { aiJobId, stepName, stepStatus, startedAt: new Date(), completedAt: new Date() } });
    }
  }
}
