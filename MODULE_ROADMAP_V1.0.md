# MODULE_ROADMAP_V1.0.md

# MYEV Media / AI Content Operating System (AI-COS)

## Development Module Roadmap

**Version:** 1.0\
**Status:** FINAL\
**Phase:** Post-Phase-0 (Module 1F freeze / Module 2 pre-kickoff)\
**Approved:** YES — Owner decision, 2026-08-22\
**Document State:** FROZEN — future changes to module numbering, sequencing, or the dependency graph require an Architecture Change Request per `ARCHITECTURE_CHANGE_REQUEST_PROCESS_V1.0.md`; routine status updates (marking a module's progress) do not — see §10.

---

# 1. Purpose

This document is the authoritative mapping between product specifications and engineering development module numbering. It exists because no other document in the frozen Phase-0 set ever defined what "Module 2," "Module 3," etc. mean — a gap discovered and reconciled during the Module 1F freeze review (2026-08-22).

---

# 2. Authority Boundary

This document does **not** replace, override, or duplicate any existing authority:

- **FRD (`AI_CONTENT_OPERATING_SYSTEM_FUNCTIONAL_REQUIREMENT_DOCUMENT_V1.0.md`)** remains the sole authority for *functional requirements* — what each capability must do.
- **Product Backlog (`AI_CONTENT_OPERATING_SYSTEM_PRODUCT_BACKLOG_V1.0.md`)** remains the sole authority for *product capabilities and priorities* (P0–P3, Epics).
- **ADRs (`ARCHITECTURE_DECISION_RECORDS_V1.0.md`)** remain the sole authority for *architecture decisions*.
- **Individual engine specifications** (`KNOWLEDGE_PACK_ENGINE_V1.0.md`, `BLOG_AUTOMATION_ENGINE_V1.0.md`, etc.) remain the sole authority for *engine-specific contracts and design*.
- **This document (`MODULE_ROADMAP_V1.0.md`)** is authority for exactly one thing: **development module numbering, dependency order, and implementation sequencing** — the question "what is Module N, and in what order do we build it," which no other document answers.

Where this document assigns a module a name or scope, that name/scope is always sourced from one of the four authorities above — never invented independently. Every module entry in §5 cites its source.

---

# 3. Numbering-Conflict Background

During the Module 1F freeze review, four independent, non-isomorphic sequencing signals were found to coexist in the repository, none referencing the others:

1. **Git/tag delivery-phase convention** — `Module 1` → sub-phases `1A–1F`, with "Module 2" never defined anywhere.
2. **`AI_CONTENT_MODULE_DESIGN_V1.0.md`'s 22-item numbered feature map** — a different axis (Auth=1, Workspace=2, Project=3...), explicitly caveated elsewhere (`PRODUCT_REQUIREMENT_SPECIFICATION_V1.0.md`) as not 1:1 with real build/screen boundaries.
3. **FRD §4–§16** — the functional-requirement section order, cross-referenced by every other spec via `FR-XXX-NNN` IDs.
4. **Product Backlog Epics 1–9** — priority buckets, explicitly *not* a build sequence (proven: Epic 9's "Background Jobs" and "Audit Logs," both P0, were already delivered ahead of Epics 2–8, because they were cross-cutting infrastructure needed early).

This document reconciles all four into one sequence, using FRD section order and Backlog priority as the primary signals (since both are frozen, cross-referenced, and internally consistent), with the git delivery-phase convention adopted going forward as the vocabulary ("Module N") this document assigns meaning to.

---

# 4. Module 1 Historical Reconstruction

**Module 1 — Foundation & Infrastructure. Status: COMPLETE / FROZEN** (tag `v1.9.1-module-1f-frozen`, commit `f3417a26008b1e9a047cf9082d10a4341e74b957`).

| Sub-phase | Delivered | FRD § | Backlog item |
|---|---|---|---|
| 1A | Platform foundation, Docker Compose, CI | — | — |
| 1B1 | Auth & RBAC | §4 | Epic 1 (P0) |
| 1C | Workspace, membership, invitations, Projects | §5 | Epic 1 (P0) |
| 1D | Media assets schema | §23 | Epic 4 (storage only) |
| 1E | Generic content foundation (items/series/versioning) | — (infra) | — |
| 1F (Milestones 1–8.3) | Queue/Scheduler/Retry/Dead-letter/Event bus/Outbox/Event-consumer execution | — (cross-cutting infra) | Epic 9 "Background Jobs" (P0) |

Module 1 delivered **zero AI-generation, zero content-automation, and zero external-AI-integration capability.** It is pure platform substrate. This is a deliberate, correct scope boundary, not a gap.

---

# 5. Complete Future Module Map

| # | Official Name | Classification | Status | Architecture Checkpoint |
|---|---|---|---|---|
| 1 | Foundation & Infrastructure | Foundation | **COMPLETE / FROZEN** | N/A — already frozen |
| 2 | Knowledge Pack Engine | Foundation | **COMPLETE / FROZEN** | Completed — ACR-014 approved & closed 2026-08-22 |
| 3 | AI Provider Abstraction Layer + AI Agent Framework (core) | Platform | **COMPLETE / FROZEN** | Completed — Phases 3.1-3.5 shipped via PRs #31-38, all merged with green CI. No ACR required (§10). |
| 4 | Research Engine + Trend Discovery + Keyword Engine | Core Engine | **COMPLETE / FROZEN (P0)** | Completed — Phases 4.1-4.4 shipped via PRs #40-43, all merged with green CI. FR-RES-003 Competitor Analysis deferred (P1, not P0-blocking). Relational `keywords`/`keyword_clusters` persistence (DB Design §5.8) deferred pending a real downstream consumer. No Module 5 work included. No ACR required (§10). |
| 5 | Content Planner | Core Engine | **FUNCTIONALLY COMPLETE / FROZEN (P0)** | Completed — Phase 5.1 shipped via PR #45, merged with green CI. FR-PLAN-002 Topic Cluster Planning implemented (persisted `keywords`/`keyword_clusters`/`keyword_cluster_members`/`topic_clusters`, promoting Module 4 Research output into durable planning records). FR-PLAN-003 Content Series was already complete (Module 1E). FR-PLAN-001 Editorial Calendar deferred — `content_items` structurally requires a real, validated `body` at creation (DTO/schema/Ownership Matrix all assign real content_item creation to Module 6/7 Blog/Video Automation, not Content Planner); no scheduled-date field or PLANNED/IDEA status exists in frozen schema, and the DB Design's `schedules` entity (§5.7) is an undefined stub with no field list, unlike every other entity in that document. Same deferral pattern as Module 4's own Competitor Analysis/keyword-persistence deferrals (row above). No ACR required (§10, routine status edit). |
| 6 | Blog Automation + Content Scoring Engine (shared foundation) | Content Engine | **FUNCTIONALLY COMPLETE / FROZEN (P0)** | Completed — Phases 6.1–6.5 shipped via PRs #49–57, all merged with green CI. **6.1** shared content-type-agnostic Content Scoring foundation (universal categories SEO/Viral/Content Quality/Engagement/Business + separate Blog dimension not folded into the composite; `content_scores`/`seo_reports` persistence; generic scoring service + API). **6.2** Blog Brief/Outline/Draft/SEO-Metadata agents, `blog_articles` persistence, provider abstraction + durable AI-job integration. **6.3** full Blog orchestration — lifecycle + quality gates, immutable draft versions, SEO persistence, Module 8 internal-linking seam (`engine_not_available`, zero suggestions, non-error), six-check QA, scoring integration, review-gate seal (generic content-item lifecycle route cannot bypass Blog gates), idempotency/read-side (`GET`) correctness. **6.4** Blog navigation/list/create/detail, 8-stage pipeline UI, QA panel, score panel, review controls, responsive UI (Blog-facing score read re-gated `BLOG_VIEW`; generation stays `SEO_SCORE`). **6.5** security request-header log redaction, CI test-isolation hardening, staging preflight, real Postgres backup, staging deployment + the two Module 6 migrations (`content_scoring`, `blog_agents`), plus two auth defects found and fixed en route — auth-recovery frontend (`/forgot-password`, `/reset-password`, `/activate`) and expired-reset-token status persistence — and the global password minimum confirmed at 12 characters (no composition rules). **§11 Content Scoring shared-engine gate: PASSED** — the engine is a content-type-agnostic registry/contract, not Blog-specific, verified by `content-scoring.e2e` + the Blog dimension being a separate registered dimension; Module 7 may now enter its own checkpoint. **Phase 6.5-D staging UAT: PASS WITH CONDITIONS** — infrastructure, authenticated UI, Blog list/create/detail structure, provider-unavailable safe handling (no fake success, polling stops, reload-stable), RBAC and review-gate protection all verified (live where reachable, regression-verified downstream); the successful live AI golden path (Brief→Outline→Draft→SEO) is **`BLOCKED_PROVIDER_CONFIGURATION`** — staging has no AI provider credentials by design, not a product defect. Deferred (genuine downstream dependencies, non-blocking): AI provider staging configuration + a later live golden-path verification once configured; the actual internal-linking engine (Module 8); actual publishing (Module 9, "publish-ready" is display/status only here); optional compact-stepper "Step N of 8" caption below 640px (future UI polish, not a defect). No ACR required (§10, routine status edit). Freeze tag: `v6.0.0-module-6-functionally-complete`. |
| 7 | Video Automation | Content Engine | **FUNCTIONALLY COMPLETE / FROZEN** | Completed — checkpoint confirmed Module 7 extends Module 6's Content Scoring Engine (Video/Thumbnail dimensions registered alongside Blog, one shared composite, no fork — verified at freeze). Phases 7.1–7.8 shipped via PRs #59–72, all merged with green CI, final freeze SHA `78f562c`. Full brief→script→scene→assets→voice→subtitles→render→QA→SEO→review pipeline; dedicated `apps/render-worker` + real Remotion engine; real staging Remotion render + six-check QA both naturally PASS (Gates #4/#5 derived live, never hand-set); PG credential rotated; presigned media preview fixed to a real browser-reachable public endpoint (audio/image/video previews all live-verified from outside the VPS); login brute-force lock now cleared on a successful password reset; password policy widened to 8–64 characters; a genuine e2e test-cleanup race found and fixed during freeze regression (`video-render-qa.e2e-spec.ts`). Full regression green: 589 E2E tests (185 worker + 9 render-worker + 395 API) + Remotion smoke, on the final tagged SHA. VIDEO_RENDER/VIDEO_APPROVE RBAC and the generic-review-bypass seal both explicitly e2e-covered. Manual browser UAT (390px, 768px, keyboard navigation, video detail/pipeline usability) user-confirmed. Live AI provider golden path remains `BLOCKED_PROVIDER_CONFIGURATION` (no OpenAI/Azure credentials on staging) — non-blocking, same precedent as Module 6. Freeze tag: `v7.0.0-module-7-functionally-complete`. |
| 8 | AI Internal Linking Engine | Content Engine (cross-cutting) | **FUNCTIONALLY COMPLETE / FROZEN** | Completed — Phases 8.1–8.8 shipped via PRs #73–79 (8.1 domain/persistence, 8.2 candidate discovery + relevance, 8.3 deterministic anchor recommendation, 8.4 human-review API + Module 6 Blog seam, 8.5 orphan/cluster/link-health intelligence, 8.6 frontend, 8.7 staging deployment + UAT with zero defects found, 8.8 hardening + freeze), all merged with green CI. Freeze tag: `v8.0.0-module-8-functionally-complete`. Scope explicitly v1, Blog → Blog only (source DRAFT/IN_PROGRESS, target APPROVED only); deterministic throughout — zero AI/provider dependency for any required capability, proven end to end on real staging infrastructure with no provider credentials configured. Frozen product decision: a REJECTED source/target pair may be re-suggested by a later Generate run (REJECTED is history, not a permanent suppression) — intentional per the Phase 8.1 partial-unique-index design, not a defect; the frontend now surfaces a small contextual hint when this applies. Non-blocking carried debt (§10 freeze record has the full narrative): the `reconcileWorkspace()` scheduler wrapper (read-time safety alone fully covers correctness, staging UAT proved this), `internalLinkingPolicy.maxLinksPerArticle` (parsed but not behaviorally wired to generation limits — never surfaced to users as an enforced promise, so no correctness/security exposure), and anchor-edit audit granularity (captured in the row's own evidence JSON, not a dedicated AuditAction — no frozen security requirement mandates one). |
| 9 | Publishing Engine | Distribution | **FUNCTIONALLY COMPLETE / FROZEN** | Completed — Phases 9.1–9.7 shipped via PRs #80–86 (9.1 persistence foundation, 9.2 provider/readiness abstraction, 9.3 scheduler/worker dispatch, 9.4 WordPress connector, 9.5 YouTube connector + a pre-merge checkpoint-encryption security correction, 9.6 Facebook/Instagram connectors, 9.7 account management + publication UI), all merged with green CI. Phase 9.8 staging deployment + UAT (backup `pre_module9_20260905T074320Z.sql.gz`, migration `20260904083027_module_9_phase_9_1_publishing_foundation` applied, zero pending) found and fixed one real defect: the staging deploy runbook's `prisma migrate deploy` step never re-runs the idempotent RBAC seed (`seedRbac()`), so `PUBLISH_CHANNEL_MANAGE` — added by this module — was silently absent from every pre-existing workspace's Owner/Administrator role until the seed was run manually; fixed on staging and the deploy runbook updated to require it on every future deploy that adds a permission constant. RBAC (read vs. manage split), workspace isolation, OAuth graceful-degradation-when-unconfigured (clean `422 PUBLISHING_OAUTH_PROVIDER_NOT_CONFIGURED`, no crash), and the WordPress validate-before-persist path were all proven live against real staging infrastructure. Real end-to-end provider golden paths (WordPress publish, YouTube/Meta OAuth + publish) remain `BLOCKED_EXTERNAL_CONFIGURATION` — no OAuth client credentials configured and no authorized safe WordPress target on staging, same precedent as Module 6/7's `BLOCKED_PROVIDER_CONFIGURATION` — not a code defect. Facebook's disclosed crash-after-non-idempotent-publish and Instagram's narrow unrecoverable-media-id race (Phase 9.6) are operator-actionable via the Phase 9.7 manual-reconciliation UI rather than silently stuck, verified via deterministic tests. Deterministic test suite green throughout (shared/worker/api/web). Freeze tag: `v9.0.0-module-9-functionally-complete`. **Post-freeze stabilization** (main advanced to `7bd4d92` after the freeze tag, which remains untouched at `c17f92e`): PR #88 added a real authenticated `SmtpEmailProvider` (TLS, port 465) alongside the existing `MailpitEmailProvider` — Mailpit stays the local/test default; staging now sends through a real mailbox (`noreply@evspine.com` via Hostinger, smoke-verified) instead of being permanently Mailpit-only. PR #89 fixed a real defect manual browser UAT found: the publish wizard's "Select content" step reused `BlogService.list()`/`VideoService.list()`, which are deliberately scoped to items carrying Module 6/7 pipeline metadata — a real Approved Blog created outside that pipeline (e.g. a Module 8 UAT fixture) was silently invisible to Publishing. Fixed via a dedicated `GET .../publications/content-candidates` querying `ContentItemsService.list()` directly; zero Module 6/7/8 files touched. Browser UAT re-confirmed the fix: the Approved Blog now appears, is selectable, and the channel-compatibility gate at Step 2 behaves correctly. Real external-provider golden-path UAT (WordPress/YouTube/Facebook/Instagram) remains `BLOCKED_EXTERNAL_CONFIGURATION`, deferred until dedicated test accounts/destinations exist — not a defect. Patch tag: `v9.0.1-defect-9-001`. |
| 10 | Social Media Automation | Distribution | **FUNCTIONALLY COMPLETE / FROZEN** | Completed — Phases 10.1–10.8 shipped via PRs #91–96, all merged with green CI. **10.1** `SOCIAL_POST` domain/persistence foundation (a real, RBAC-gated `ContentItem` derivative — never a fork of the generic lifecycle; the generic content-items route's own submit-for-review is sealed against `SOCIAL_POST`, exactly mirroring Blog/Video's own bypass-prevention pattern). **10.2** `SocialCaptionAgent`/`HashtagAgent` generation foundation — create-from-source requires an already-APPROVED Blog or Video (never a freeform/synthetic source), generates caption then hashtags synchronously, and persists nothing at all if either call fails (no placeholder `SocialPost`, unlike Blog's own `NEW_BLOG_PLACEHOLDER_BODY` precedent — a deliberate Phase 10.2 divergence). **10.3** human review + versioning — an edit or regeneration always creates a new immutable `ContentVersion`, never mutates one in place; AI provenance moved onto a per-version `SocialVersionGeneration` row (never a mutable column on `SocialPost` itself) specifically so regeneration can never silently overwrite an earlier version's own caption/hashtag job attribution. **10.4** the Social→Module 9 handoff — approval writes the exact approved caption+hashtags into `ContentItem.metadata.publishing.caption` (a passive read model Module 9 later consumes) and never auto-creates a `Publication` or enqueues a publish job; Module 9 remains the sole authority over actual external execution. **10.5** media-aware Meta publishing — Facebook v1 supports a genuine caption-only text-post path (media optional) alongside its existing video-post path; Instagram v1 requires compatible media and returns a truthful not-ready result otherwise; media selection lives on a new per-version `SocialVersionMedia` row (identical "never mutate, always append" reasoning as `SocialVersionGeneration`) referencing only existing media — a Blog's own `featuredMediaAssetId` or a Video's existing platform-matched render (`REEL_TARGET_PLATFORM_BY_SOCIAL_PLATFORM`, never an arbitrary render) — no new image generation, no new video rendering. Facebook's photo endpoint needs multipart upload the shared `MetaGraphClient` has no primitive for, so an IMAGE attachment on Facebook throws a disclosed, permanent `FACEBOOK_SOCIAL_IMAGE_NOT_YET_SUPPORTED` rather than a silently broken call. **10.6** the Social Media frontend — nav, list, a 4-step create wizard, detail/edit (caption/hashtag/CTA, regenerate, an existing-media-only picker, truthful per-platform readiness), full review lifecycle, per-version history, and a "Send to Publishing" handoff deep-linking into Module 9's own existing wizard (a real, pre-existing `PublishFlow` content-type gap this handoff exposed — Facebook/Instagram's own SOCIAL_POST capability, already live since 10.5, had never been reflected in that wizard's content-type filter — was corrected as part of the handoff, not a new capability). **10.7** staging deployment (backup `pre_module10_20260906T065041Z.sql.gz`, 4 new migrations applied cleanly, zero pending) + full UAT on real staging data and real pre-existing RBAC-tier accounts (Owner/Content-Writer/SEO-Specialist) — the complete lifecycle (create → generate-blocked-safely → edit → regenerate → submit → both approve and reject-then-re-approve paths → version history → Publishing handoff) was proven end-to-end; zero real defects found (one synthetic-fixture setup gap was self-caught and corrected — real posts reach `IN_PROGRESS` via an internal `start()` call the fixture initially omitted). **10.8** targeted hardening/freeze — re-verified workspace isolation, cross-workspace source/media rejection, VIEW-cannot-mutate and EDIT-cannot-approve-without-APPROVE, the generic-lifecycle-bypass seal, and Module 9/Social permission independence, all against existing e2e coverage plus direct source inspection; confirmed `SocialVersionGeneration`/`SocialVersionMedia` are genuinely create-only (grep-verified zero `.update()`/`.delete()` call sites); confirmed no raw AI prompts/provider secrets ever leave the Social API's read models; query-plan-verified the new `social_posts` composite indexes are actually used (index scan, sub-millisecond on real staging data); a keyboard/focus pass (not separately exercised in 10.7) confirmed full tab reachability and a real visible focus ring on the Publishing-handoff link; the two Phase 10.7 synthetic staging fixtures were archived (not hard-deleted) via the real, already-existing generic archive action, preserving full audit history. Zero code changes were required — Module 10 froze exactly at the Phase 10.6 runtime (staging SHA `5dd05a265c6875f41a739b66c9f49c0ca0789df0`, unchanged since). Real external golden paths remain **`BLOCKED_PROVIDER_CONFIGURATION`** (no AI provider key) and **`BLOCKED_EXTERNAL_CONFIGURATION`** (no Meta/Facebook/Instagram credentials) on staging — same precedent as every prior module, not a defect; two Media UAT sub-cases (a real Blog featured image, a real compatible Video render) are `NOT_EXECUTED_DATA_UNAVAILABLE` for lack of a real fixture on staging, not a defect either. Phase 10.7 UAT result: **PASS WITH CONDITIONS**. Freeze tag: `v10.0.0-module-10-functionally-complete`. |
| 11 | Content Distribution (earned media) | Distribution | NOT STARTED | Required before start |
| 12 | Analytics & Growth Engine | Growth | NOT STARTED | Required before start |
| 13 | Content Memory Engine | Platform / cross-cutting | NOT STARTED — position flexible | Required before start — see §12 |
| — | Administration / remaining platform surface, Notifications | Platform (ongoing) | Partially covered by Module 1 (RBAC, audit); not a discrete numbered module | N/A |

### Per-module detail

**Module 2 — Knowledge Pack Engine**
- Sources: `KNOWLEDGE_PACK_ENGINE_V1.0.md`, FRD §6, Backlog Epic 1 (P0), ADR-004
- Dependencies: Module 1 (Workspace, RBAC, Audit) only
- Major capabilities: Industry Profile, Trusted Sources, Prompt Library, Brand Rules, SEO Rules, Competitor Library, Content Templates, Publishing Strategy; Draft/Active/Archived lifecycle
- Explicit exclusions: no AI provider calls, no content generation — pure workspace-scoped CRUD
- Reuses: Module 1's SessionGuard/WorkspaceContextGuard/PermissionGuard, audit logging, `KP_VIEW/KP_CREATE/KP_UPDATE/KP_DELETE` permissions (already named in `AI_CONTENT_ROLE_PERMISSION_MATRIX_V1.0.md`)

**Module 3 — AI Provider Abstraction Layer + AI Agent Framework (core)**
- Sources: `AI_PROVIDER_ABSTRACTION_LAYER_V1.0.md`, `AI_AGENT_FRAMEWORK_V1.0.md`, ADR-003
- Dependencies: Module 1 (Queue Engine) only — independent of Module 2 (see §11 of the prior reconciliation report for the independence analysis)
- Major capabilities: Provider adapters (OpenAI/Gemini/Claude), request/response normalization, cost/token tracking, retry/fallback, `ai_usage_logs`; minimal orchestrator + "AI Job" wrapper integrated with Module 1F's Queue Engine (Category A/B execution)
- Explicit exclusions: no concrete agent implementations (Research Agent, Blog Agent, etc.) — those belong to the modules that need them; building the full 15-agent framework here would be premature abstraction with nothing to prove it against
- Reuses: Module 1F's QueueRegistry/EventRegistry pattern, BackgroundJob lifecycle, retry/dead-letter

**Module 4 — Research Engine + Trend Discovery + Keyword Engine**
- Sources: FRD §7–§8, Backlog Epic 2 (P0/P1), `AI_AGENT_FRAMEWORK_V1.0.md` (Research/Trend/Keyword Agents)
- Dependencies: Modules 2, 3
- Major capabilities: trusted-source research collection, trend velocity/opportunity scoring, keyword clustering/intent/competition estimation
- Explicit exclusions: Competitor Analysis is P1, not P0 — may be deferred within this module if it threatens scope; no content drafting yet

**Module 5 — Content Planner**
- Sources: FRD §9, Backlog Epic 2 tail
- Dependencies: Module 4
- Major capabilities: editorial calendar, topic clusters, content series planning, publishing recommendations
- Explicit exclusions: no actual content generation

**Module 6 — Blog Automation + Content Scoring Engine (shared foundation)**
- Sources: `BLOG_AUTOMATION_ENGINE_V1.0.md`, `CONTENT_SCORING_ENGINE_V1.0.md`, FRD §10, Backlog Epic 3 (P0)
- Dependencies: Module 5, Module 1E (generic content foundation)
- Major capabilities: full Blog pipeline (brief→outline→draft→SEO→internal linking→QA→human review→publish-ready); **the shared, content-type-agnostic Content Scoring Engine is established here** — see §11
- Explicit exclusions: video/social-specific scoring dimensions (added by Module 7, not redesigned)

**Module 7 — Video Automation**
- Sources: `VIDEO_AUTOMATION_ENGINE_V1.0.md`, FRD §11, Backlog Epic 3/4 (P0/P1)
- Dependencies: Module 5, Module 6 (must reuse, not reimplement, its Content Scoring Engine — see §11)
- Major capabilities: full Video pipeline (brief→script→scene→assets→voice→subtitles→render→QA→SEO→publish-ready); adds Video Score and Thumbnail Score dimensions to the existing shared scoring engine
- Explicit exclusions: building any parallel/divergent scoring mechanism is out of scope — forbidden by §11

**Module 8 — AI Internal Linking Engine**
- Sources: FRD §12–§13, `AI_INTERNAL_LINKING_ENGINE_V1.0.md`, Backlog Epic 5 (P0/P1)
- Dependencies: Modules 6, 7 (needs real published-content-shaped data to link/optimize against)
- Major capabilities: knowledge-graph-driven internal linking (deterministic candidate discovery, relevance scoring, anchor recommendation, human review), orphan-content detection, topic-cluster link-health intelligence
- **Status: FUNCTIONALLY COMPLETE / FROZEN** (see §5's table row and §10's freeze tag for the full record). Delivered exactly `AI_INTERNAL_LINKING_ENGINE_V1.0.md`'s scope, Blog → Blog v1. General on-page metadata/schema optimization and standalone ranking-probability recommendations (distinct capabilities the original roadmap line grouped under the same "SEO Engine" label but which were never covered by a cited FRD/spec section beyond this internal-linking doc) were never built and remain open — a future module or Module 8 v2 extension, not a Module 8 v1 defect or partial delivery.

**Module 9 — Publishing Engine**
- Sources: FRD §14, Backlog Epic 6 (P0/P1)
- Dependencies: Modules 6, 7, 8, Module 1F (Queue/Scheduler/Retry)
- Major capabilities: multi-account publishing, scheduling, publishing history, retry queue — the shared publishing core other channels build on
- Explicit exclusions: platform-specific social logic (captions, hashtags, engagement monitoring) — that is Module 10's distinct domain, not folded in here (owner decision, see §13)
- **Status: FUNCTIONALLY COMPLETE / FROZEN** (see §5's table row for the full record). Delivered the shared publishing core across WordPress, YouTube, Facebook, and Instagram — connectors, scheduling, retry/cancel, and account management/UI — plus a manual-reconciliation domain for the two channels' disclosed non-idempotent-outcome edge cases. Real external-provider golden paths are `BLOCKED_EXTERNAL_CONFIGURATION` on staging (no OAuth app credentials, no authorized WordPress target), not a defect.

**Module 10 — Social Media Automation**
- Sources: `SOCIAL_MEDIA_AUTOMATION_ENGINE_V1.0.md`, Backlog Epic 3 tail
- Dependencies: Module 9 (reuses its publishing/scheduling core) — may be implemented in a closely coordinated engineering phase with Module 9, but remains a separately contracted, separately owned domain (see §13)
- Major capabilities: `SOCIAL_POST` generated from an already-APPROVED Blog or Video via `SocialCaptionAgent` + `HashtagAgent`; Facebook (caption-only or video media) and Instagram (media required) as the v1 platforms; human review/versioning identical in spirit to Blog/Video's own immutable-`ContentVersion` discipline; existing-media-only selection (`SocialVersionMedia`, never new generation/rendering); a passive metadata handoff into Module 9, which remains the sole authority over actual external publishing — Module 10 itself never calls a Facebook/Instagram/Meta API directly.
- **Status: FUNCTIONALLY COMPLETE / FROZEN** (see §5's table row for the full record). Engagement monitoring and a performance dashboard — named in this module's original scope line above — were never built: no FRD/spec section beyond `SOCIAL_MEDIA_AUTOMATION_ENGINE_V1.0.md`'s own platform-optimization/generation scope was ever cited for them during Phases 10.1–10.8, and they depend on real external publish history that does not yet exist (Module 9's external golden paths remain `BLOCKED_EXTERNAL_CONFIGURATION`) — deferred as a future Module 10 extension or folded into Module 12 (Analytics & Growth Engine), not a Module 10 v1 defect or partial delivery, matching the exact precedent Module 8's own freeze record set for capabilities named in a roadmap line but never covered by a cited spec section.

**Module 11 — Content Distribution (earned media)**
- Sources: `CONTENT_DISTRIBUTION_ENGINE_V1.0.md`, FRD §15, Backlog Epic 7 (P1/P2)
- Dependencies: Module 9
- Major capabilities: guest-post/community/directory opportunity discovery, platform matching, submission tracking, performance tracking

**Module 12 — Analytics & Growth Engine**
- Sources: `ANALYTICS_ENGINE_V1.0.md`, `AI_GROWTH_ENGINE_V1.0.md`, FRD §16, Backlog Epic 8 (P0/P1)
- Dependencies: Modules 9, 10, 11 (needs real publishing/distribution history to analyze)
- Major capabilities: metrics collection/aggregation, dashboards, growth recommendations, ROI/viral scoring, closes the Content Scoring Engine's Learning Loop

**Module 13 — Content Memory Engine** *(position flexible — see §12)*
- Sources: `CONTENT_MEMORY_ENGINE_V1.0.md` — **not present in the P0 Backlog's Epics 1–9**; kept in scope per explicit owner decision, not the Backlog's own prioritization
- Dependencies: Modules 4, 6, 7, 12 (needs real research, content, and performance data to index/retrieve/learn from)
- Major capabilities: research/content/SEO/AI-decision/performance memory layers, knowledge graph, similarity/duplicate detection, retrieval-before-generation

---

# 6. Dependency Graph

```
Module 1 (frozen) ──┬──► Module 2 (Knowledge Pack)  ──┐
                     │                                  │
                     └──► Module 3 (Provider + Agent    │
                          Framework core)  ─────────────┤
                                                          ▼
                                          Module 4 (Research/Trend/Keyword)
                                                          │
                                                          ▼
                                          Module 5 (Content Planner)
                                                          │
                                                          ▼
                                    Module 6 (Blog + shared Content Scoring)
                                                          │
                                                          ▼
                                    Module 7 (Video — reuses Scoring Engine)
                                                          │
                                                          ▼
                                    Module 8 (AI Internal Linking Engine)
                                                          │
                                                          ▼
                                    Module 9 (Publishing Engine)
                                                    │
                                          ┌─────────┴─────────┐
                                          ▼                   ▼
                              Module 10 (Social Media)   Module 11 (Distribution)
                                          │                   │
                                          └─────────┬─────────┘
                                                     ▼
                                       Module 12 (Analytics & Growth)
                                                     │
                                                     ▼
                              Module 13 (Content Memory — flexible timing,
                              earliest viable: once 4/6/7/12 have real data)
```

Modules 2 and 3 are independent of each other (parallelizable). Modules 10 and 11 both depend only on Module 9 (parallelizable after Module 9).

---

# 7. FRD ↔ Backlog ↔ Module Mapping

| FRD § | Backlog Epic | Module |
|---|---|---|
| §4 Auth | Epic 1 | 1 (done) |
| §5 Workspace | Epic 1 | 1 (done) |
| §6 Knowledge Pack | Epic 1 | 2 |
| — (ADR-003, Epic 9) | Epic 9 | 3 |
| §7 Research Engine | Epic 2 | 4 |
| §8 Keyword Engine | Epic 2 | 4 |
| §9 Content Planner | Epic 2 | 5 |
| §10 Blog Automation | Epic 3 | 6 |
| §11 Video Automation | Epic 3/4 | 7 |
| §12 SEO Engine | Epic 5 | 8 |
| §13 Internal Linking | Epic 5 | 8 |
| §14 Publishing Engine | Epic 6 | 9 |
| — (own spec, Epic 3 tail) | Epic 3 | 10 |
| §15 Distribution Engine | Epic 7 | 11 |
| §16 Analytics & Growth | Epic 8 | 12 |
| — (own spec, not in Backlog) | none | 13 |

---

# 8. Module Status Matrix

| Module | Status | Depends on status |
|---|---|---|
| 1 | COMPLETE / FROZEN | — |
| 2 | COMPLETE / FROZEN (`v2.0.0-module-2-frozen`) | Module 1 ✓ |
| 3 | COMPLETE / FROZEN (`v3.0.0-module-3-frozen`) | Module 1 ✓ |
| 4 | COMPLETE / FROZEN | Modules 2, 3 ✓ |
| 5 | FUNCTIONALLY COMPLETE / FROZEN | Module 4 ✓ |
| 6 | FUNCTIONALLY COMPLETE / FROZEN | Module 5 ✓ |
| 7 | FUNCTIONALLY COMPLETE / FROZEN | Modules 5, 6 ✓ |
| 8 | FUNCTIONALLY COMPLETE / FROZEN | Modules 6 ✓, 7 ✓ |
| 9 | FUNCTIONALLY COMPLETE / FROZEN | Module 8 ✓ |
| 10 | FUNCTIONALLY COMPLETE / FROZEN | Module 9 ✓ |
| 11 | NOT STARTED | Module 9 |
| 12 | NOT STARTED | Modules 9, 10, 11 |
| 13 | NOT STARTED | Modules 4, 6, 7, 12 |

---

# 9. Architecture-Checkpoint Policy

Every module in §5 requires an architecture checkpoint before implementation begins, matching Owner Decision 3 ("subject to an architecture checkpoint before each module begins"). A checkpoint confirms: the module's scope against its cited source documents, its dependency modules are actually complete, no frozen contract from a completed module needs to change, and (for Modules 6/7 specifically) the Content Scoring Engine gate in §11. Checkpoints are lightweight reviews, not ACRs — they don't change any frozen document, they verify readiness to build against what's already frozen.

---

# 10. Module Completion/Freeze Policy

Reuses the precedent already established by Module 1F: each module ends with a real, CI-verified freeze record (an annotated git tag with a full narrative — the pattern used for `v1.6.0` through `v1.9.1`), not a new governance file per module. This document's own **Module Status Matrix (§8)** is updated at that point — a routine status edit, not a structural change, and does **not** require an ACR. A **structural** change to this document — reordering modules, adding/removing/splitting/merging a module, changing the dependency graph — **does** require an ACR, since it changes an architectural decision this document now has authority over (per §2's authority boundary and this document's own `FROZEN` state, consistent with `ARCHITECTURE_CHANGE_REQUEST_PROCESS_V1.0.md`'s scope: "Applies to every document marked `Document State: FROZEN`").

---

# 11. Content Scoring — Shared-Engine Decision

**Decision: Established as a shared foundation phase inside Module 6 (Blog Automation), not as its own standalone module, and not left to emerge independently inside each content engine.**

Reasoning:
- Content Scoring's own specification (`CONTENT_SCORING_ENGINE_V1.0.md`) already defines a single composite architecture (`SEO Score + Viral Score + Quality Score + Engagement Score + Business Score → Overall Content Score`) with content-type-specific *dimensions* (Blog Score, Video Score, Thumbnail Score) plugging into that one shared formula — it was never designed as N separate engines.
- Building it as a fully standalone module *before* any content engine exists would risk designing its Video/Thumbnail dimensions against guesswork, since no Video pipeline data shape would exist yet to validate against — the kind of premature abstraction this codebase's own engineering discipline avoids (Module 1F never built speculative scaffolding ahead of a real consumer).
- Module 6 (Blog, FRD §10) is the first content engine in dependency order, so it is where the shared engine gets its first real, end-to-end proof — matching the project's established pattern of building shared infrastructure (QueueRegistry, EventRegistry) once, generically, against its first real consumer, then reusing it unchanged.

**Enforcement mechanism (guarantees no incompatible reimplementation):** Module 6's architecture checkpoint (§9) includes an explicit internal gate — the Content Scoring Engine sub-phase must be reviewed and frozen as genuinely content-type-agnostic (a shared scoring registry/contract, not Blog-specific code) before Module 6 is considered complete. **Module 7 (Video) may not begin until that specific gate has passed**, and Module 7's own checkpoint requires it to extend the existing engine (adding Video/Thumbnail dimensions) rather than create a new one. This mirrors Module 1F's Category A/B event-consumer pattern: one shared executor, multiple registered manifests — never a forked copy per type.

---

# 12. Content Memory Placement Policy

Kept in scope as **Module 13**, per explicit owner decision — not silently deferred or dropped, despite its absence from the Backlog's own P0–P3 Epics 1–9. Its exact position in the timeline remains deliberately flexible: it depends on Modules 4 (Research), 6/7 (Content), and 12 (Analytics) having produced real research, content, and performance data, since its core function (retrieval-before-generation, duplicate detection, performance-informed recommendations) is meaningless without that data existing. It is not assigned a fixed calendar position beyond "after those four modules have real data flowing" — the architecture checkpoint at the time it's scheduled will confirm sufficient data exists.

---

# 13. Social Media — Architectural Boundary Decision

Kept as **Module 10**, a distinct module from Module 9 (Publishing Engine) — not collapsed into it, per explicit owner decision. Rationale for keeping them separately numbered while allowing coordinated delivery: they already have separate frozen specifications (no dedicated `PUBLISHING_ENGINE_V1.0.md` exists — Publishing's contract lives in FRD §14 only — while `SOCIAL_MEDIA_AUTOMATION_ENGINE_V1.0.md` is its own frozen document with platform-specific concerns Publishing's FRD section never addresses: caption/hashtag generation, per-platform multi-account management, engagement monitoring). Module 10 depends on and reuses Module 9's scheduling/publishing core rather than reimplementing it, and the two **may** be executed as one coordinated engineering phase/sprint if that proves efficient — but they remain separately contracted, separately tested, separately freezable modules, so Social Media's domain boundary is never permanently absorbed into Publishing's.

---

# 14. Change-Control Policy for Future Roadmap Changes

- **Status updates** (marking a module NOT STARTED → IN PROGRESS → COMPLETE, updating §8's matrix): routine, no ACR, recorded via the module's own freeze tag per §10.
- **Structural changes** (reordering, adding, removing, splitting, or merging a module; changing §6's dependency graph; changing the Content Scoring/Content Memory/Social Media boundary decisions in §11–13): require an Architecture Change Request per `ARCHITECTURE_CHANGE_REQUEST_PROCESS_V1.0.md`, exactly as any other `Document State: FROZEN` document. This document's own version increments (`v1.0 → v1.1`) follow that process's existing versioning rules — minor bump for non-breaking additions, major bump for breaking/architectural reordering.
- This policy itself prevents the exact ambiguity this document was created to resolve from recurring at Module 3, 4, and beyond: every future "what comes next" question has one authoritative place to look, and one governed process to change it.
