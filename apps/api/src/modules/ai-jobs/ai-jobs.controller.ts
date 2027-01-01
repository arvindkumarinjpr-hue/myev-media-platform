import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Req, UnprocessableEntityException, UseGuards } from "@nestjs/common";
import { RESEARCH_AGENT_V1 } from "@myev/shared";
import { randomUUID } from "crypto";
import type { Request } from "express";
import { CurrentWorkspace } from "../../common/decorators/current-workspace.decorator";
import { RequirePermission } from "../../common/decorators/require-permission.decorator";
import { SessionGuard } from "../../common/guards/session.guard";
import { WorkspaceContextGuard, type WorkspaceContext } from "../../common/guards/workspace-context.guard";
import { PermissionGuard } from "../../common/guards/permission.guard";
import { PERMISSIONS } from "../rbac/permissions.constants";
import type { AiJob } from "../../../generated/prisma";
import { AiJobSubmissionService } from "./ai-job-submission.service";
import { CreateAiJobDto } from "./dto/create-ai-job.dto";

/**
 * Module 3 Phase 3.3 — the generic, agent-agnostic durable AI Job API
 * (API_AND_INTEGRATION_SPECIFICATION_V1.0.md §20/§22's own async-job
 * pattern: 202 Accepted + QUEUED, poll GET for status). No Research/
 * Blog/Video-specific endpoint — every future content-generation
 * endpoint is meant to become a thin wrapper around this one primitive,
 * per that same spec section, not built here (no business agents exist
 * yet).
 *
 * GET never exposes BackgroundJob internals (bullmqJobId, attempts,
 * processorVersion, etc.) — only the safe, product-useful ai_jobs fields
 * (Part 22 of this phase's own spec).
 */
function serialize(job: AiJob & { knowledgePack: { publicId: string } }) {
  return {
    publicId: job.publicId,
    agentIdentifier: job.agentName,
    agentVersion: job.agentVersion,
    status: job.status,
    knowledgePackVersionId: job.knowledgePack.publicId,
    providerUsed: job.providerUsed,
    modelUsed: job.modelUsed,
    tokenUsage: job.tokenUsage,
    costEstimate: job.costEstimate,
    // Module 3 Phase 3.5 — the exact temperature/maxTokens/timeoutMs
    // resolveAgentExecution() resolved for this execution, completing
    // the existing provenance fields above.
    generationSettings: job.generationSettings,
    outputPayload: job.outputPayload,
    errorCode: job.errorCode,
    errorMessageSafe: job.errorMessageSafe,
    correlationId: job.correlationId,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
  };
}

/**
 * Audit remediation — server-attested agent input cannot come from a
 * client.
 *
 * The Research agent's `verifiedSources` are what make its citations
 * trustworthy: ResearchService builds them from the Knowledge Pack's own
 * sources after checking each one, and the agent's output validation
 * accepts a citation only if it names one of them. This generic route
 * passes `input` through as sent, so a caller could submit the Research
 * agent here with a hand-written `verifiedSources` list and receive a
 * result whose findings are marked "source_backed" against sources
 * nobody verified (and that are not in the Knowledge Pack at all).
 *
 * `verifiedSources` is a REQUIRED field of that agent's input, so there
 * is no honest way to run it from here — it is refused outright, and the
 * field is refused on any agent so the same attested-input name cannot
 * be smuggled through another one. ResearchService calls
 * AiJobSubmissionService directly and is unaffected.
 */
const PIPELINE_ONLY_AGENT_IDENTIFIERS: readonly string[] = [RESEARCH_AGENT_V1.identifier];
const SERVER_ATTESTED_INPUT_FIELDS = ["verifiedSources"] as const;

function assertDirectlySubmittable(dto: CreateAiJobDto): void {
  if (PIPELINE_ONLY_AGENT_IDENTIFIERS.includes(dto.agentIdentifier)) {
    throw new UnprocessableEntityException({
      code: "AI_JOB_AGENT_NOT_DIRECTLY_SUBMITTABLE",
      message: `"${dto.agentIdentifier}" can only be run through its own endpoint, which verifies its sources.`,
    });
  }
  const input: unknown = dto.input;
  if (typeof input === "object" && input !== null && SERVER_ATTESTED_INPUT_FIELDS.some((field) => field in input)) {
    throw new UnprocessableEntityException({
      code: "AI_JOB_INPUT_INVALID",
      message: "Agent input contains a field that only the server may supply.",
    });
  }
}

@Controller("api/v1/workspaces/:workspaceId/ai/jobs")
@UseGuards(SessionGuard, WorkspaceContextGuard, PermissionGuard)
export class AiJobsController {
  constructor(private readonly aiJobs: AiJobSubmissionService) {}

  @Post()
  @RequirePermission(PERMISSIONS.AI_JOB_CREATE)
  @HttpCode(HttpStatus.ACCEPTED)
  async submit(@CurrentWorkspace() workspace: WorkspaceContext, @Body() dto: CreateAiJobDto, @Req() req: Request) {
    assertDirectlySubmittable(dto);
    const correlationId = (req.headers["x-request-id"] as string | undefined) ?? randomUUID();
    const job = await this.aiJobs.submit(workspace.id, workspace.userInternalId, dto, correlationId);
    return { data: serialize(job) };
  }

  @Get(":aiJobId")
  @RequirePermission(PERMISSIONS.AI_JOB_VIEW)
  async findOne(@CurrentWorkspace() workspace: WorkspaceContext, @Param("aiJobId") aiJobId: string) {
    const job = await this.aiJobs.findOne(workspace.id, aiJobId);
    return { data: serialize(job) };
  }
}
