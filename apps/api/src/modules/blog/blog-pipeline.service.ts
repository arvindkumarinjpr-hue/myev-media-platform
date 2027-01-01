import { randomUUID } from "crypto";
import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import {
  BLOG_BRIEF_AGENT_V1,
  BLOG_DRAFT_AGENT_V1,
  BLOG_OUTLINE_AGENT_V1,
  BlogBriefAgentOutput,
  BlogDraftAgentOutput,
  BlogOutlineAgentOutput,
  SEO_METADATA_AGENT_V1,
  SeoMetadataAgentOutput,
} from "@myev/shared";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { Prisma, type ContentItemStatus } from "../../../generated/prisma";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AiJobSubmissionService } from "../ai-jobs/ai-job-submission.service";
import { ContentScoringService } from "../content-scoring/content-scoring.service";
import { ContentBodyValidator } from "../content/content-body-validator";
import { InternalLinkDiscoveryService } from "../internal-links/internal-link-discovery.service";
import { InternalLinksQueryService } from "../internal-links/internal-links-query.service";
import { BLOG_ERRORS } from "./blog.errors";
import { deriveStage, emptyPipelineState, isPublishReady, readPipelineState, unmetReviewGates, writePipelineState } from "./blog-pipeline-state";
import { runQaChecks } from "./blog-qa";
import type { BriefStageState, DraftStageState, OutlineStageState, SeoStageState, BlogPipelineState, InternalLinkingStageState, InternalLinkingSuggestion } from "./blog-pipeline.types";

export interface BlogActor {
  userPublicId: string;
  userInternalId: string;
}

interface RequestContext {
  ipAddress?: string;
  correlationId: string;
}

/** Statuses in which the pipeline may still mutate an item (mirrors Module 1E EDITABLE_STATUSES). */
const EDITABLE_STATUSES: ContentItemStatus[] = ["DRAFT", "IN_PROGRESS"];

const LOCK_COLUMNS = `
  id, public_id AS "publicId", workspace_id AS "workspaceId", content_type AS "contentType",
  title, status, metadata, created_by AS "createdById", current_version_id AS "currentVersionId"
`;

interface LockedItem {
  id: string;
  publicId: string;
  workspaceId: string;
  contentType: string;
  title: string;
  status: ContentItemStatus;
  metadata: unknown;
  createdById: string;
  currentVersionId: string | null;
}

type GenerationStageKey = "brief" | "outline" | "draft" | "seo";

/**
 * Module 6 Phase 6.3 — Blog pipeline orchestration.
 *
 * Reuses, never reimplements: Module 3's `AiJobSubmissionService` (every
 * agent call is a durable `ai.execute.v1` job — no new queue/processor),
 * Module 1E's content-item lifecycle + immutable `content_versions`,
 * Module 6.1's `ContentScoringService` (all scoring math + persistence),
 * Module 2's Knowledge Pack authority (exact-version, ADR-004
 * non-substitution). The per-item stage bookkeeping lives in the generic
 * `content_items.metadata.blogPipeline` bag — no brief/outline/pipeline
 * tables (an explicit Phase 6.3 boundary).
 *
 * Every method is workspace-scoped structurally (a `workspaceId`
 * predicate on every query) and locks the `content_items` row
 * (`FOR UPDATE`) before reading-then-writing pipeline state, so
 * concurrent stage requests serialize instead of corrupting the blob.
 */
@Injectable()
export class BlogPipelineService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly aiJobs: AiJobSubmissionService,
    private readonly scoring: ContentScoringService,
    private readonly bodyValidator: ContentBodyValidator,
    private readonly internalLinkDiscovery: InternalLinkDiscoveryService,
    private readonly internalLinksQuery: InternalLinksQueryService,
  ) {}

  // ---------------------------------------------------------------------
  // Shared resolution + locking
  // ---------------------------------------------------------------------

  private async lockItem(tx: Prisma.TransactionClient, itemId: string): Promise<LockedItem> {
    const [row] = await tx.$queryRaw<LockedItem[]>`SELECT ${Prisma.raw(LOCK_COLUMNS)} FROM content_items WHERE id = ${itemId}::uuid FOR UPDATE`;
    if (!row) throw new NotFoundException({ code: "CONTENT_ITEM_NOT_FOUND", message: "Content item not found." });
    return row;
  }

  private assertEditable(item: LockedItem): void {
    if (!EDITABLE_STATUSES.includes(item.status)) {
      throw new ConflictException({
        code: BLOG_ERRORS.BLOG_PIPELINE_ITEM_NOT_EDITABLE,
        message: `The article is "${item.status}" — pipeline stages can only run while it is DRAFT or IN_PROGRESS.`,
      });
    }
  }

  private async persistState(tx: Prisma.TransactionClient, item: LockedItem, state: BlogPipelineState, audit: { action: "CONTENT_ITEM_UPDATED"; afterState: Record<string, unknown>; actorInternalId: string | null; ipAddress?: string }): Promise<void> {
    await tx.contentItem.update({ where: { id: item.id }, data: { metadata: writePipelineState(item.metadata, state) as Prisma.InputJsonValue } });
    await this.audit.recordWithinTransaction(tx, {
      action: audit.action,
      actorUserId: audit.actorInternalId,
      workspaceId: item.workspaceId,
      entityType: "content_item",
      entityId: item.publicId,
      afterState: audit.afterState,
      ipAddress: audit.ipAddress,
    });
  }

  // ---------------------------------------------------------------------
  // AI job reconciliation — reflect real ai_jobs state into the pipeline
  // ---------------------------------------------------------------------

  private readonly outputSchemas = {
    brief: BlogBriefAgentOutput,
    outline: BlogOutlineAgentOutput,
    draft: BlogDraftAgentOutput,
    seo: SeoMetadataAgentOutput,
  } as const;

  /**
   * For every generation stage that is GENERATING with a linked AI job,
   * pull the real ai_jobs row and advance the stage: COMPLETED + valid
   * output → READY (+ materialize a content_version for `draft`, a
   * blog_articles row for `seo`); COMPLETED + invalid output, or
   * FAILED/TIMED_OUT → FAILED with a reason. QUEUED/RUNNING → untouched.
   * Never fabricates output; never repairs it. A stage that is not yet
   * APPROVED and still carries an aiJobPublicId is always re-synced to
   * the linked job's current truth (so a job that later succeeds on a
   * retry lifts the stage out of a transient FAILED).
   *
   * MUTATING — only ever called from an authorized mutating stage method,
   * under a `content_items` row lock, inside that mutation's transaction.
   * A `GET` (BLOG_VIEW) never reaches this; it uses `projectStages`, which
   * derives the same live status with zero writes.
   */
  private async finalizeStages(tx: Prisma.TransactionClient, item: LockedItem, state: BlogPipelineState): Promise<{ state: BlogPipelineState; changed: boolean }> {
    let changed = false;
    for (const key of ["brief", "outline", "draft", "seo"] as GenerationStageKey[]) {
      const stage = state[key];
      if (!stage.aiJobPublicId || stage.status === "APPROVED") continue;
      const job = await tx.aiJob.findFirst({ where: { workspaceId: item.workspaceId, publicId: stage.aiJobPublicId, deletedAt: null } });
      if (!job) continue;

      if (job.status === "FAILED" || job.status === "TIMED_OUT") {
        if (stage.status !== "FAILED") {
          this.markStageFailed(state, key, job.errorCode ?? `AI job ${job.status}`);
          changed = true;
        }
        continue;
      }
      if (job.status !== "COMPLETED") continue;
      // Idempotency: a stage already READY with its artifact reference
      // materialized is finished — never re-run persistence for it.
      if (
        stage.status === "READY" &&
        (key !== "draft" || state.draft.contentVersionPublicId) &&
        (key !== "seo" || state.seo.blogArticlePublicId)
      ) {
        continue;
      }

      const parsed = await this.validateAgentOutput(key, job.outputPayload);
      if (!parsed.ok) {
        this.markStageFailed(state, key, `AI output failed ${key} schema validation`);
        changed = true;
        continue;
      }

      if (key === "brief") state.brief = { ...state.brief, status: "READY", artifact: parsed.value as BlogBriefAgentOutput, failureReason: null };
      else if (key === "outline") state.outline = { ...state.outline, status: "READY", artifact: parsed.value as BlogOutlineAgentOutput, failureReason: null };
      else if (key === "draft") {
        const versionPublicId =
          state.draft.contentVersionPublicId ?? (await this.persistDraftVersion(tx, item, stage.aiJobPublicId, parsed.value as BlogDraftAgentOutput));
        state.draft = { ...state.draft, status: "READY", artifact: parsed.value as BlogDraftAgentOutput, contentVersionPublicId: versionPublicId, failureReason: null };
      } else {
        const blogArticlePublicId = await this.persistSeoArticle(tx, item, parsed.value as SeoMetadataAgentOutput);
        state.seo = { ...state.seo, status: "READY", artifact: parsed.value as SeoMetadataAgentOutput, blogArticlePublicId, failureReason: null };
      }
      changed = true;
    }
    return { state, changed };
  }

  /**
   * READ-ONLY. Given the persisted pipeline state and the current
   * `ai_jobs` rows for its generation stages, returns a NEW state whose
   * generation-stage `status` fields reflect live job truth (a COMPLETED
   * job with schema-valid output shows as READY; a FAILED job or invalid
   * output shows as FAILED) — WITHOUT writing anything: no metadata
   * update, no content_versions, no blog_articles, no audit. The
   * materialized `contentVersionPublicId` / `blogArticlePublicId` stay
   * exactly as persisted (they populate only when an authorized mutating
   * path calls `finalizeStages`). This is what `GET /blog/:id`
   * (BLOG_VIEW) uses.
   */
  private async projectStages(state: BlogPipelineState, jobsByPublicId: Map<string, { status: string; outputPayload: unknown; errorCode: string | null }>): Promise<BlogPipelineState> {
    const derived: BlogPipelineState = JSON.parse(JSON.stringify(state));
    for (const key of ["brief", "outline", "draft", "seo"] as GenerationStageKey[]) {
      const stage = derived[key];
      if (!stage.aiJobPublicId || stage.status === "APPROVED" || stage.status === "READY") continue;
      const job = jobsByPublicId.get(stage.aiJobPublicId);
      if (!job) continue;
      if (job.status === "FAILED" || job.status === "TIMED_OUT") {
        this.patchStage(derived, key, { status: "FAILED", failureReason: stage.failureReason ?? job.errorCode ?? `AI job ${job.status}` });
        continue;
      }
      if (job.status !== "COMPLETED") continue;
      const parsed = await this.validateAgentOutput(key, job.outputPayload);
      this.patchStage(
        derived,
        key,
        parsed.ok ? { status: "READY" } : { status: "FAILED", failureReason: `AI output failed ${key} schema validation` },
      );
    }
    return derived;
  }

  private markStageFailed(state: BlogPipelineState, key: GenerationStageKey, reason: string): void {
    this.patchStage(state, key, { status: "FAILED", failureReason: reason });
  }

  /** Type-safe per-key merge into one of the four generation stages. */
  private patchStage(
    state: BlogPipelineState,
    key: GenerationStageKey,
    patch: Partial<BriefStageState> & Partial<OutlineStageState> & Partial<DraftStageState> & Partial<SeoStageState>,
  ): void {
    if (key === "brief") state.brief = { ...state.brief, ...patch } as BriefStageState;
    else if (key === "outline") state.outline = { ...state.outline, ...patch } as OutlineStageState;
    else if (key === "draft") state.draft = { ...state.draft, ...patch } as DraftStageState;
    else state.seo = { ...state.seo, ...patch } as SeoStageState;
  }

  private async validateAgentOutput(key: GenerationStageKey, payload: unknown): Promise<{ ok: true; value: object } | { ok: false }> {
    if (!payload || typeof payload !== "object") return { ok: false };
    const ctor = this.outputSchemas[key] as new () => object;
    const instance = plainToInstance(ctor, payload as object);
    const errors = await validate(instance as object, { whitelist: false });
    return errors.length === 0 ? { ok: true, value: instance } : { ok: false };
  }

  /**
   * FR-BLOG-003: the generated draft becomes a real immutable
   * content_versions row — never overwriting history.
   *
   * Exactly-once, keyed on the generating AI job's publicId: the caller
   * already skips this when `state.draft.contentVersionPublicId` is set,
   * and this method additionally refuses to create a second row for the
   * same `generatedByAiJobPublicId` even if the metadata reference were
   * ever lost. Both guards run under the same `content_items` row lock as
   * the state write, so concurrent finalizations serialize.
   */
  private async persistDraftVersion(tx: Prisma.TransactionClient, item: LockedItem, aiJobPublicId: string, draft: BlogDraftAgentOutput): Promise<string> {
    const alreadyMaterialized = await tx.contentVersion.findFirst({
      where: { contentItemId: item.id, body: { path: ["generatedByAiJobPublicId"], equals: aiJobPublicId } },
      select: { publicId: true },
    });
    if (alreadyMaterialized) return alreadyMaterialized.publicId;

    const rendered = this.renderDraftBody(item.title, aiJobPublicId, draft);
    this.bodyValidator.validate("BLOG", rendered);
    const latest = await tx.contentVersion.findFirst({ where: { contentItemId: item.id }, orderBy: { versionNumber: "desc" } });
    const versionNumber = (latest?.versionNumber ?? 0) + 1;
    const version = await tx.contentVersion.create({
      data: { id: randomUUID(), publicId: randomUUID(), contentItemId: item.id, versionNumber, body: rendered as Prisma.InputJsonValue, createdById: item.createdById },
    });
    await tx.contentItem.update({ where: { id: item.id }, data: { currentVersionId: version.id } });
    await this.audit.recordWithinTransaction(tx, {
      action: "CONTENT_VERSION_CREATED",
      actorUserId: item.createdById,
      workspaceId: item.workspaceId,
      entityType: "content_item",
      entityId: item.publicId,
      afterState: { versionNumber, source: "blog-draft-agent", generatedByAiJobPublicId: aiJobPublicId },
    });
    return version.publicId;
  }

  private renderDraftBody(title: string, aiJobPublicId: string, draft: BlogDraftAgentOutput): Record<string, unknown> {
    const md = [
      `# ${title}`,
      "",
      draft.introduction,
      ...draft.bodySections.flatMap((s) => ["", `${"#".repeat(Math.min(Math.max(s.level, 2), 4))} ${s.heading}`, "", s.content]),
      "",
      "## Conclusion",
      "",
      draft.conclusion,
      "",
      `**${draft.cta}**`,
      ...(draft.faqs.length > 0 ? ["", "## FAQ", ...draft.faqs.flatMap((f) => ["", `### ${f.question}`, "", f.answer])] : []),
    ].join("\n");
    return { content: md, blogDraft: draft as unknown as Record<string, unknown>, generatedBy: "blog-draft-agent", generatedByAiJobPublicId: aiJobPublicId };
  }

  /** FR-SEO-001/002: persist/update the ONE blog_articles row for this item (workspace-safe 1:1). */
  private async persistSeoArticle(tx: Prisma.TransactionClient, item: LockedItem, seo: SeoMetadataAgentOutput): Promise<string> {
    const existing = await tx.blogArticle.findFirst({ where: { workspaceId: item.workspaceId, contentItemId: item.id } });
    if (existing) {
      const updated = await tx.blogArticle.update({
        where: { id: existing.id },
        data: {
          metaTitle: seo.metaTitle,
          metaDescription: seo.metaDescription,
          urlSlug: seo.urlSlug,
          schemaMarkup: seo.schemaMarkup as Prisma.InputJsonValue,
          updatedById: item.createdById,
        },
      });
      return updated.publicId;
    }
    const created = await tx.blogArticle.create({
      data: {
        id: randomUUID(),
        publicId: randomUUID(),
        workspaceId: item.workspaceId,
        contentItemId: item.id,
        metaTitle: seo.metaTitle,
        metaDescription: seo.metaDescription,
        urlSlug: seo.urlSlug,
        schemaMarkup: seo.schemaMarkup as Prisma.InputJsonValue,
        createdById: item.createdById,
      },
    });
    return created.publicId;
  }

  // ---------------------------------------------------------------------
  // Stage: generation (brief / outline / draft / seo)
  // ---------------------------------------------------------------------

  /**
   * Two-phase so the AI-job submission (its own transaction) never nests
   * inside the item lock: phase 1 validates prerequisites and CLAIMS the
   * stage (status → GENERATING) under the row lock — a concurrent request
   * now sees GENERATING and is rejected; phase 2 records the job id, or
   * rolls the stage to FAILED if submission threw.
   */
  private async runGenerationStage(
    workspaceId: string,
    actor: BlogActor,
    itemPublicId: string,
    key: GenerationStageKey,
    ctx: RequestContext,
  ): Promise<void> {
    const { agentInput, knowledgePackVersionId } = await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const reconciled = await this.finalizeStages(tx, item, state);
      const cur = reconciled.state;
      if (cur[key].status === "GENERATING") {
        throw new ConflictException({ code: BLOG_ERRORS.BLOG_STAGE_ALREADY_RUNNING, message: `The ${key} stage is already generating.` });
      }
      this.assertPrerequisites(key, cur);

      const input = this.buildAgentInput(key, item, cur);

      // Claim + reset downstream (regenerating an already-approved stage
      // is an explicit transition — never a silent invalidation).
      this.claimStage(cur, key);
      await this.persistState(tx, item, cur, {
        action: "CONTENT_ITEM_UPDATED",
        afterState: { [`blogPipeline.${key}.status`]: "GENERATING" },
        actorInternalId: actor.userInternalId,
        ipAddress: ctx.ipAddress,
      });
      return { agentInput: input, knowledgePackVersionId: cur.knowledgePackVersionId };
    });

    let jobPublicId: string | null = null;
    let submitError: string | null = null;
    try {
      const job = await this.aiJobs.submit(
        workspaceId,
        actor.userInternalId,
        { agentIdentifier: this.agentFor(key).identifier, agentVersion: this.agentFor(key).version, knowledgePackVersionId, input: agentInput },
        ctx.correlationId,
      );
      jobPublicId = job.publicId;
    } catch (err) {
      submitError = err instanceof Error ? err.message : "AI job submission failed";
    }

    await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      if (jobPublicId) {
        this.patchStage(state, key, { aiJobPublicId: jobPublicId, status: "GENERATING", failureReason: null });
      } else {
        this.patchStage(state, key, { status: "FAILED", failureReason: submitError ?? "AI job submission failed" });
      }
      await this.persistState(tx, item, state, {
        action: "CONTENT_ITEM_UPDATED",
        afterState: { [`blogPipeline.${key}.aiJobPublicId`]: jobPublicId, [`blogPipeline.${key}.status`]: state[key].status },
        actorInternalId: actor.userInternalId,
        ipAddress: ctx.ipAddress,
      });
    });

    if (submitError) {
      throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_STAGE_AI_OUTPUT_INVALID, message: `Could not start ${key} generation: ${submitError}` });
    }
  }

  private async loadLockedPipeline(tx: Prisma.TransactionClient, workspaceId: string, itemPublicId: string): Promise<{ item: LockedItem; state: BlogPipelineState }> {
    const found = await tx.contentItem.findFirst({ where: { publicId: itemPublicId, workspaceId, deletedAt: null }, select: { id: true, contentType: true } });
    if (!found || found.contentType !== "BLOG") throw new NotFoundException({ code: "CONTENT_ITEM_NOT_FOUND", message: "Content item not found." });
    const item = await this.lockItem(tx, found.id);
    if (item.workspaceId !== workspaceId) throw new NotFoundException({ code: "CONTENT_ITEM_NOT_FOUND", message: "Content item not found." });
    const state = readPipelineState(item.metadata);
    if (!state) throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_NOT_A_PIPELINE_ITEM, message: "This blog content item was not started as a pipeline article." });
    return { item, state };
  }

  private claimStage(state: BlogPipelineState, key: GenerationStageKey): void {
    const order: GenerationStageKey[] = ["brief", "outline", "draft", "seo"];
    const from = order.indexOf(key);
    // The claimed stage + every downstream generation stage reset — a
    // regenerated brief invalidates the outline built on it, etc.
    const fresh = emptyPipelineState(state.knowledgePackVersionId);
    for (let i = from; i < order.length; i++) {
      const k = order[i];
      if (k === "brief") state.brief = { ...fresh.brief, status: i === from ? "GENERATING" : "PENDING" };
      else if (k === "outline") state.outline = { ...fresh.outline, status: i === from ? "GENERATING" : "PENDING" };
      else if (k === "draft") state.draft = { ...fresh.draft, status: i === from ? "GENERATING" : "PENDING" };
      else state.seo = { ...fresh.seo, status: i === from ? "GENERATING" : "PENDING" };
    }
    // Deterministic downstream gates also reset when an upstream artifact changes.
    state.internalLinking = emptyPipelineState(state.knowledgePackVersionId).internalLinking;
    state.qa = emptyPipelineState(state.knowledgePackVersionId).qa;
    state.scoring = emptyPipelineState(state.knowledgePackVersionId).scoring;
  }

  private assertPrerequisites(key: GenerationStageKey, state: BlogPipelineState): void {
    if (key === "outline" && state.brief.status !== "APPROVED") {
      throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_BRIEF_NOT_APPROVED, message: "The brief must be approved before outline generation." });
    }
    if (key === "draft" && state.outline.status !== "APPROVED") {
      throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_OUTLINE_NOT_APPROVED, message: "The outline must be approved (Quality Gate #2) before draft generation." });
    }
    if (key === "seo" && (state.draft.status !== "READY" || !state.draft.contentVersionPublicId)) {
      throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_DRAFT_NOT_READY, message: "A generated draft is required before the SEO pass." });
    }
  }

  private agentFor(key: GenerationStageKey) {
    return { brief: BLOG_BRIEF_AGENT_V1, outline: BLOG_OUTLINE_AGENT_V1, draft: BLOG_DRAFT_AGENT_V1, seo: SEO_METADATA_AGENT_V1 }[key];
  }

  private buildAgentInput(key: GenerationStageKey, item: LockedItem, state: BlogPipelineState): Record<string, unknown> {
    const topic = item.title;
    if (key === "brief") return { topic };
    const brief = state.brief.artifact;
    if (!brief) throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_BRIEF_NOT_READY, message: "The approved brief artifact is missing." });
    if (key === "outline") {
      return {
        topic,
        searchIntent: brief.searchIntent,
        targetAudience: brief.targetAudience,
        primaryKeyword: brief.primaryKeyword,
        secondaryKeywords: brief.secondaryKeywords,
        ctaObjective: brief.ctaObjective,
      };
    }
    const outline = state.outline.artifact;
    if (!outline) throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_OUTLINE_NOT_READY, message: "The approved outline artifact is missing." });
    if (key === "draft") {
      return {
        topic,
        h1: outline.h1,
        sections: outline.sections,
        faqPlan: outline.faqPlan,
        primaryKeyword: brief.primaryKeyword,
        secondaryKeywords: brief.secondaryKeywords,
        targetAudience: brief.targetAudience,
        ctaObjective: brief.ctaObjective,
      };
    }
    const draft = state.draft.artifact;
    if (!draft) throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_DRAFT_NOT_READY, message: "The generated draft artifact is missing." });
    return {
      topic,
      title: outline.h1,
      primaryKeyword: brief.primaryKeyword,
      secondaryKeywords: brief.secondaryKeywords,
      articleSummary: draft.introduction.slice(0, 500) || draft.conclusion.slice(0, 500),
    };
  }

  async generateBrief(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.runGenerationStage(workspaceId, actor, itemPublicId, "brief", ctx);
  }
  async generateOutline(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.runGenerationStage(workspaceId, actor, itemPublicId, "outline", ctx);
  }
  async generateDraft(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.runGenerationStage(workspaceId, actor, itemPublicId, "draft", ctx);
  }
  async generateSeo(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.runGenerationStage(workspaceId, actor, itemPublicId, "seo", ctx);
  }

  // ---------------------------------------------------------------------
  // Stage: approvals (brief / outline)
  // ---------------------------------------------------------------------

  async approveBrief(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.approveGeneration(workspaceId, actor, itemPublicId, "brief", ctx);
  }
  async approveOutline(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.approveGeneration(workspaceId, actor, itemPublicId, "outline", ctx);
  }

  private async approveGeneration(workspaceId: string, actor: BlogActor, itemPublicId: string, key: "brief" | "outline", ctx: RequestContext): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const reconciled = (await this.finalizeStages(tx, item, state)).state;
      const stage = reconciled[key];
      if (stage.status === "FAILED") {
        throw new UnprocessableEntityException({ code: key === "brief" ? BLOG_ERRORS.BLOG_BRIEF_NOT_READY : BLOG_ERRORS.BLOG_OUTLINE_NOT_READY, message: `The ${key} generation failed — regenerate it before approving.` });
      }
      if (stage.status !== "READY") {
        throw new UnprocessableEntityException({
          code: key === "brief" ? BLOG_ERRORS.BLOG_BRIEF_NOT_READY : BLOG_ERRORS.BLOG_OUTLINE_NOT_READY,
          message: `The ${key} is "${stage.status}" — it must be generated and READY before approval.`,
        });
      }
      const approvedPatch = { status: "APPROVED" as const, approvedAt: new Date().toISOString(), approvedByUserPublicId: actor.userPublicId };
      if (key === "brief") reconciled.brief = { ...reconciled.brief, ...approvedPatch };
      else reconciled.outline = { ...reconciled.outline, ...approvedPatch };
      await this.persistState(tx, item, reconciled, {
        action: "CONTENT_ITEM_UPDATED",
        afterState: { [`blogPipeline.${key}.status`]: "APPROVED" },
        actorInternalId: actor.userInternalId,
        ipAddress: ctx.ipAddress,
      });
    });
  }

  // ---------------------------------------------------------------------
  // Stage: internal linking (FR-BLOG-005 seam — Module 8 not built)
  // ---------------------------------------------------------------------

  /**
   * Module 8 Phase 8.4 — the intentional seam completion. FR-BLOG-005:
   * "No related content found → pass completes with zero suggestions,
   * not an error." Module 8's real, deterministic discovery + anchor
   * engine (Phase 8.2/8.3) now runs here instead of the Phase 6.3 stub;
   * the pipeline stage contract itself (SEO-ready precondition, always
   * reaching COMPLETED, the InternalLinkingSuggestion shape, QA depending
   * only on status) is unchanged — see the Phase 8.4 characterization
   * tests in blog-pipeline.e2e-spec.ts, which pass identically before and
   * after this change.
   *
   * InternalLinksService.create()/updateAnchor() (called transitively via
   * internalLinkDiscovery.generateForSource()) each run their OWN
   * transaction and cannot be nested inside this method's own item-
   * locking transaction — same reason runQa() gathers its own external
   * data (loadBrandTerms()/loadWorkspaceBlogCorpus()) BEFORE its
   * transaction rather than inside it. Three steps, not one:
   *
   *  1. Lock + finalizeStages + verify SEO READY, and — critically —
   *     PERSIST that reconciliation if it changed anything. This is
   *     required, not optional: GET (projectReadModel) is deliberately,
   *     testedly read-only and never persists a pending AI-job
   *     reconciliation (see "GET ... is strictly read-only" elsewhere in
   *     this suite) — a mutating call is the only place that happens, so
   *     this step's persist is what makes "SEO READY" durably true
   *     before Module 8 ever runs.
   *  2. Module 8's own transaction(s) — discovery, then the current live
   *     suggestion list.
   *  3. Lock again, finalizeStages again (a no-op now — step 1 already
   *     persisted it, so every idempotency guard in finalizeStages
   *     short-circuits), re-verify SEO READY (closes the race window to
   *     just the duration of step 2), set internalLinking, persist.
   *
   * Only LIVE (GENERATED/ACCEPTED) recommendations are mapped into the
   * lightweight suggestions[] snapshot — this reflects the source's
   * CURRENT full set of live recommendations (not just ones newly
   * created by this call), so a repeated call safely reports the true
   * up-to-date picture. The full lifecycle/evidence stays in
   * internal_links; only a lightweight { targetContentItemPublicId,
   * anchorText, reason } snapshot is copied here, per the frozen
   * contract.
   */
  async runInternalLinking(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const { state: reconciled, changed } = await this.finalizeStages(tx, item, state);
      if (reconciled.seo.status !== "READY") {
        throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_SEO_NOT_READY, message: "The SEO pass must complete before internal linking." });
      }
      if (changed) {
        await this.persistState(tx, item, reconciled, {
          action: "CONTENT_ITEM_UPDATED",
          afterState: { "blogPipeline.reconciledBeforeInternalLinking": true },
          actorInternalId: actor.userInternalId,
          ipAddress: ctx.ipAddress,
        });
      }
    });

    await this.internalLinkDiscovery.generateForSource(workspaceId, itemPublicId, actor.userInternalId, { ipAddress: ctx.ipAddress });
    const views = await this.internalLinksQuery.listForItem(workspaceId, itemPublicId);
    const liveSuggestions: InternalLinkingSuggestion[] = views
      .filter((v) => v.status === "GENERATED" || v.status === "ACCEPTED")
      .map((v) => ({ targetContentItemPublicId: v.targetContentItemPublicId, anchorText: v.anchorText, reason: v.reason }));

    await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const reconciled = (await this.finalizeStages(tx, item, state)).state;
      if (reconciled.seo.status !== "READY") {
        throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_SEO_NOT_READY, message: "The SEO pass must complete before internal linking." });
      }
      const reason: InternalLinkingStageState["reason"] = liveSuggestions.length > 0 ? "suggestions_generated" : "no_related_content_found";
      reconciled.internalLinking = { status: "COMPLETED", suggestions: liveSuggestions, reason, completedAt: new Date().toISOString() };
      await this.persistState(tx, item, reconciled, {
        action: "CONTENT_ITEM_UPDATED",
        afterState: { "blogPipeline.internalLinking.status": "COMPLETED", "blogPipeline.internalLinking.reason": reason, "blogPipeline.internalLinking.suggestionCount": liveSuggestions.length },
        actorInternalId: actor.userInternalId,
        ipAddress: ctx.ipAddress,
      });
    });
  }

  // ---------------------------------------------------------------------
  // Stage: QA (FR-BLOG-006 — deterministic checks)
  // ---------------------------------------------------------------------

  async runQa(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    const brandTerms = await this.loadBrandTerms(workspaceId);
    const corpusTexts = await this.loadWorkspaceBlogCorpus(workspaceId, itemPublicId);
    await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const reconciled = (await this.finalizeStages(tx, item, state)).state;
      if (reconciled.draft.status !== "READY" || !reconciled.draft.artifact) {
        throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_DRAFT_NOT_READY, message: "A generated draft is required before QA." });
      }
      if (reconciled.internalLinking.status !== "COMPLETED") {
        throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_INTERNAL_LINKING_NOT_COMPLETE, message: "The internal-linking pass must complete before QA (FR-BLOG-006 depends on FR-BLOG-005)." });
      }
      const checks = runQaChecks({
        draft: reconciled.draft.artifact,
        primaryKeyword: reconciled.brief.artifact?.primaryKeyword ?? "",
        brandTerms,
        corpusTexts,
      });
      reconciled.qa = { status: "COMPLETED", checks, completedAt: new Date().toISOString() };
      await this.persistState(tx, item, reconciled, {
        action: "CONTENT_ITEM_UPDATED",
        afterState: { "blogPipeline.qa.status": "COMPLETED", "blogPipeline.qa.failed": checks.filter((c) => !c.passed).map((c) => c.id) },
        actorInternalId: actor.userInternalId,
        ipAddress: ctx.ipAddress,
      });
    });
  }

  private async loadBrandTerms(workspaceId: string): Promise<string[]> {
    const pack = await this.prisma.knowledgePack.findFirst({
      where: { workspaceId, status: "ACTIVE", deletedAt: null },
      select: { brandGuidelines: { select: { terminology: true } } },
    });
    if (!pack) return [];
    const terms = new Set<string>();
    for (const bg of pack.brandGuidelines) {
      const t = bg.terminology;
      if (t && typeof t === "object" && !Array.isArray(t)) {
        for (const [k, v] of Object.entries(t as Record<string, unknown>)) {
          if (typeof k === "string" && k.trim()) terms.add(k.trim());
          if (typeof v === "string" && v.trim()) terms.add(v.trim());
        }
      }
    }
    return [...terms];
  }

  private async loadWorkspaceBlogCorpus(workspaceId: string, excludeItemPublicId: string): Promise<string[]> {
    const rows = await this.prisma.contentItem.findMany({
      where: { workspaceId, contentType: "BLOG", deletedAt: null, publicId: { not: excludeItemPublicId }, currentVersionId: { not: null } },
      select: { currentVersion: { select: { body: true } } },
      take: 200,
    });
    const texts: string[] = [];
    for (const r of rows) {
      const body = r.currentVersion?.body;
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const content = (body as Record<string, unknown>).content;
        if (typeof content === "string" && content.trim()) texts.push(content);
      }
    }
    return texts;
  }

  // ---------------------------------------------------------------------
  // Stage: scoring integration (reuses Phase 6.1 — no re-implemented math)
  // ---------------------------------------------------------------------

  async runScoring(workspaceId: string, actor: BlogActor, itemPublicId: string, ctx: RequestContext): Promise<void> {
    // Gate check under the lock first, then score (ContentScoringService
    // runs its own transaction), then record the summary under the lock.
    //
    // Audit remediation (re-audit): the scoring call runs OUTSIDE the lock,
    // and the final write used to record "passed" without looking at the
    // item again. Anything that changed the article in between (a stage
    // regenerated, a new draft/SEO version, a submit for review) left a
    // passing score attached to a body that was never scored — and the
    // score is a hard review gate. The version checked here is captured
    // under the lock and must still be the current one when the result is
    // written; otherwise the result is discarded.
    const scoredVersionId = await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const { state: reconciled } = await this.finalizeStages(tx, item, state);
      if (reconciled.qa.status !== "COMPLETED") {
        throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_QA_NOT_COMPLETE, message: "QA must complete before scoring." });
      }
      await tx.contentItem.update({ where: { id: item.id }, data: { metadata: writePipelineState(item.metadata, reconciled) as Prisma.InputJsonValue } });
      // Re-read rather than trust the locked row: finalizeStages may itself
      // have just persisted a new version.
      return (await tx.contentItem.findUniqueOrThrow({ where: { id: item.id }, select: { currentVersionId: true } })).currentVersionId;
    });

    const run = await this.scoring.score(workspaceId, itemPublicId, { internalId: actor.userInternalId });

    await this.prisma.$transaction(async (tx) => {
      const { item, state } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      if (!EDITABLE_STATUSES.includes(item.status) || item.currentVersionId !== scoredVersionId || state.qa.status !== "COMPLETED") {
        throw new ConflictException({
          code: BLOG_ERRORS.BLOG_SCORING_STALE,
          message: "The article changed while it was being scored, so this score was discarded. Run scoring again.",
        });
      }
      state.scoring = {
        status: "COMPLETED",
        contentScorePublicId: run.contentScorePublicId,
        overallScore: run.result.overallScore,
        passThreshold: run.threshold.threshold,
        passed: run.threshold.passed,
        ranAt: run.calculatedAt.toISOString(),
      };
      await this.persistState(tx, item, state, {
        action: "CONTENT_ITEM_UPDATED",
        afterState: { "blogPipeline.scoring.overall": run.result.overallScore, "blogPipeline.scoring.passed": run.threshold.passed },
        actorInternalId: actor.userInternalId,
        ipAddress: ctx.ipAddress,
      });
    });
  }

  // ---------------------------------------------------------------------
  // Read model — READ-ONLY. Never locks, never opens a write transaction,
  // never persists. Safe under BLOG_VIEW.
  // ---------------------------------------------------------------------

  async projectReadModel(workspaceId: string, itemPublicId: string): Promise<Record<string, unknown>> {
    const item = await this.prisma.contentItem.findFirst({
      where: { publicId: itemPublicId, workspaceId, deletedAt: null },
      select: { id: true, publicId: true, workspaceId: true, contentType: true, title: true, status: true, metadata: true, createdById: true, currentVersionId: true },
    });
    if (!item || item.contentType !== "BLOG") throw new NotFoundException({ code: "CONTENT_ITEM_NOT_FOUND", message: "Content item not found." });
    const state = readPipelineState(item.metadata);
    if (!state) throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_NOT_A_PIPELINE_ITEM, message: "This blog content item was not started as a pipeline article." });

    const jobIds = (["brief", "outline", "draft", "seo"] as GenerationStageKey[]).map((k) => state[k].aiJobPublicId).filter((id): id is string => !!id);
    const jobs = jobIds.length
      ? await this.prisma.aiJob.findMany({ where: { workspaceId, publicId: { in: jobIds }, deletedAt: null }, select: { publicId: true, status: true, outputPayload: true, errorCode: true } })
      : [];
    const jobsByPublicId = new Map(jobs.map((j) => [j.publicId, j]));
    const derived = await this.projectStages(state, jobsByPublicId);

    return this.serializeReadModel(item as LockedItem, state, derived);
  }

  /**
   * `persisted` holds the materialized artifact references (versions,
   * articles) exactly as stored; `derived` carries the live per-stage
   * status computed read-only from the current ai_jobs rows.
   */
  private serializeReadModel(item: LockedItem, persisted: BlogPipelineState, derived: BlogPipelineState): Record<string, unknown> {
    const gates = unmetReviewGates(derived);
    return {
      contentItem: { publicId: item.publicId, title: item.title, contentType: item.contentType, status: item.status },
      knowledgePackVersionId: persisted.knowledgePackVersionId,
      currentStage: deriveStage(derived, item.status),
      publishReady: isPublishReady(item.status),
      brief: { status: derived.brief.status, aiJobPublicId: persisted.brief.aiJobPublicId, artifact: persisted.brief.artifact, approvedAt: persisted.brief.approvedAt, failureReason: derived.brief.failureReason },
      outline: { status: derived.outline.status, aiJobPublicId: persisted.outline.aiJobPublicId, artifact: persisted.outline.artifact, approvedAt: persisted.outline.approvedAt, failureReason: derived.outline.failureReason },
      draft: {
        status: derived.draft.status,
        aiJobPublicId: persisted.draft.aiJobPublicId,
        contentVersionPublicId: persisted.draft.contentVersionPublicId,
        // The structured generated draft (intro / body sections /
        // conclusion / CTA / FAQs) — read-only, same as brief/outline/seo
        // artifacts. The rendered markdown body lives in the immutable
        // content_versions row; this is the structure for a reader view.
        artifact: persisted.draft.artifact,
        // true when the AI job is done but the immutable version has not
        // yet been materialized (that happens on the next mutating stage).
        pendingFinalization: derived.draft.status === "READY" && !persisted.draft.contentVersionPublicId,
        failureReason: derived.draft.failureReason,
      },
      seo: {
        status: derived.seo.status,
        aiJobPublicId: persisted.seo.aiJobPublicId,
        blogArticlePublicId: persisted.seo.blogArticlePublicId,
        artifact: persisted.seo.artifact,
        pendingFinalization: derived.seo.status === "READY" && !persisted.seo.blogArticlePublicId,
        failureReason: derived.seo.failureReason,
      },
      internalLinking: persisted.internalLinking,
      qa: persisted.qa,
      scoring: persisted.scoring,
      reviewGatesUnmet: gates,
      canSubmitForReview: gates.length === 0 && ["DRAFT", "IN_PROGRESS"].includes(item.status),
    };
  }

  // ---------------------------------------------------------------------
  // Human-review handoff — delegates to Module 1E, never re-implements it
  // ---------------------------------------------------------------------

  /**
   * Enforce every upstream Quality Gate, then hand off. Below-threshold
   * score can never bypass this. Runs under the same authorized mutating
   * path as submit-for-review: takes the row lock, finalizes any
   * still-pending completed stage, then checks the authoritative gate
   * list against the persisted (materialized) state.
   */
  async assertReadyForReview(workspaceId: string, itemPublicId: string, actor: BlogActor, ctx: RequestContext): Promise<void> {
    const state = await this.prisma.$transaction(async (tx) => {
      const { item, state: cur } = await this.loadLockedPipeline(tx, workspaceId, itemPublicId);
      this.assertEditable(item);
      const { state: finalized, changed } = await this.finalizeStages(tx, item, cur);
      if (changed) {
        await this.persistState(tx, item, finalized, {
          action: "CONTENT_ITEM_UPDATED",
          afterState: { "blogPipeline.finalizedForReview": true },
          actorInternalId: actor.userInternalId,
          ipAddress: ctx.ipAddress,
        });
      }
      return finalized;
    });

    const gates = unmetReviewGates(state);
    if (gates.length === 0) return;
    if (gates.includes("content_score_passed")) {
      throw new UnprocessableEntityException({
        code: BLOG_ERRORS.SEO_SCORE_BELOW_THRESHOLD,
        message: `Content score ${state.scoring.overallScore ?? "?"} is below the pass threshold ${state.scoring.passThreshold ?? "?"}. Address the itemized recommendations, regenerate the draft, and re-score before review.`,
      });
    }
    const first = gates[0];
    const map: Record<string, string> = {
      brief_approved: BLOG_ERRORS.BLOG_BRIEF_NOT_APPROVED,
      outline_approved: BLOG_ERRORS.BLOG_OUTLINE_NOT_APPROVED,
      draft_generated: BLOG_ERRORS.BLOG_DRAFT_NOT_READY,
      seo_complete: BLOG_ERRORS.BLOG_SEO_NOT_READY,
      internal_linking_completed: BLOG_ERRORS.BLOG_INTERNAL_LINKING_NOT_COMPLETE,
      qa_complete: BLOG_ERRORS.BLOG_QA_NOT_COMPLETE,
      content_score_run: BLOG_ERRORS.SEO_SCORE_NOT_RUN,
    };
    throw new UnprocessableEntityException({ code: map[first] ?? BLOG_ERRORS.BLOG_QA_NOT_COMPLETE, message: `Cannot submit for review — unmet Quality Gates: ${gates.join(", ")}.` });
  }

  /**
   * READ-ONLY. The latest content score for this BLOG pipeline item —
   * overall + the five universal category scores + the Blog content-type
   * dimension score + itemized factors and recommendations + the pass
   * decision (FR-BLOG-006 / FR-SEO-003). Enumeration-safe and
   * workspace-scoped: it first resolves the item as a BLOG pipeline
   * article (`404` otherwise), then reads `ContentScoringService.
   * getLatest()`. Never runs or re-runs scoring.
   */
  async getScoreFeedback(workspaceId: string, itemPublicId: string): Promise<Record<string, unknown> | null> {
    const item = await this.prisma.contentItem.findFirst({
      where: { publicId: itemPublicId, workspaceId, deletedAt: null },
      select: { contentType: true, metadata: true },
    });
    if (!item || item.contentType !== "BLOG") {
      throw new NotFoundException({ code: "CONTENT_ITEM_NOT_FOUND", message: "Content item not found." });
    }
    if (!readPipelineState(item.metadata)) {
      throw new UnprocessableEntityException({ code: BLOG_ERRORS.BLOG_NOT_A_PIPELINE_ITEM, message: "This blog content item was not started as a pipeline article." });
    }

    const latest = await this.scoring.getLatest(workspaceId, itemPublicId);
    if (!latest) return null;
    return {
      overallScore: latest.result.overallScore,
      passThreshold: latest.threshold.threshold,
      passed: latest.threshold.passed,
      categoryScores: latest.result.categoryScores,
      dimension: latest.result.dimension,
      recommendations: latest.result.recommendations,
      factors: latest.result.factors,
      calculatedAt: latest.calculatedAt,
    };
  }
}
