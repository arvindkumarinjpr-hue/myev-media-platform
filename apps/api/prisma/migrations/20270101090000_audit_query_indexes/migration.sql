-- Audit remediation: indexes for queries the application already runs
-- (unindexed foreign keys, the scheduler tick, and the workspace-scoped
-- "newest first" lists). Indexes only — no table, column or data change.
--
-- Plain CREATE INDEX (not CONCURRENTLY): Prisma applies a migration inside
-- a transaction, where CONCURRENTLY is not allowed. Each statement blocks
-- writes to its table for the duration of the build — brief at current
-- table sizes.

-- CreateIndex
CREATE INDEX "scheduled_jobs_enabled_next_run_at_idx" ON "scheduled_jobs"("enabled", "next_run_at");

-- CreateIndex
CREATE INDEX "media_assets_content_item_id_idx" ON "media_assets"("content_item_id");

-- CreateIndex
CREATE INDEX "media_assets_workspace_id_created_at_idx" ON "media_assets"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "content_items_workspace_id_created_at_idx" ON "content_items"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_jobs_workspace_id_created_at_idx" ON "ai_jobs"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_jobs_workspace_id_agent_name_created_at_idx" ON "ai_jobs"("workspace_id", "agent_name", "created_at");

-- CreateIndex
CREATE INDEX "publications_workspace_id_requested_at_idx" ON "publications"("workspace_id", "requested_at");

-- CreateIndex
CREATE INDEX "publication_targets_publication_id_workspace_id_idx" ON "publication_targets"("publication_id", "workspace_id");
