import { randomBytes } from "crypto";
import { promises as fs } from "fs";
import { tmpdir } from "os";
import { join, resolve, sep } from "path";

/**
 * Module 7 Phase 7.5 — per-job isolated temp storage (checkpoint §28).
 * Every render attempt gets its own directory under a fixed, trusted
 * root; generated filenames are sanitized; no user-controlled path
 * component is ever joined. The directory is hard-deleted on success,
 * failure, timeout, or shutdown — never archived (FRD §21 storage table).
 *
 * Audit remediation: the directory used to be keyed by job alone. Two
 * attempts of one job can overlap (an attempt that outlives the engine's
 * timeout while its retry starts), and they then shared the directory:
 * the first attempt's `finally { cleanup() }` deleted the second one's
 * inputs and half-written output mid-render. Each attempt now gets a
 * random suffix, so cleanup only ever removes its own files.
 */
export class RenderTempDir {
  private constructor(readonly path: string) {}

  static async create(root: string, jobPublicId: string, workspacePublicId: string): Promise<RenderTempDir> {
    const base = root && root.trim() ? resolve(root) : join(tmpdir(), "myev-render");
    // job-scoped + workspace-tagged, both sanitized to a hex/uuid charset.
    const safeJob = sanitizeId(jobPublicId);
    const safeWs = sanitizeId(workspacePublicId);
    const workspaceDir = join(base, `ws-${safeWs}`);
    const jobPrefix = `job-${safeJob}-`;
    const dir = join(workspaceDir, `${jobPrefix}${randomBytes(6).toString("hex")}`);
    await fs.mkdir(dir, { recursive: true });
    // A crashed attempt never ran its cleanup, and with per-attempt names
    // its directory is no longer reused (and so removed) by the next one.
    await removeAbandonedAttemptDirs(workspaceDir, jobPrefix, dir);
    return new RenderTempDir(dir);
  }

  /** Resolves a sanitized filename WITHIN this dir — rejects any traversal. */
  file(name: string): string {
    const safe = sanitizeFilename(name);
    const full = resolve(this.path, safe);
    if (!full.startsWith(resolve(this.path) + sep)) {
      throw new Error(`render temp: refusing path outside the job dir (${name})`);
    }
    return full;
  }

  async cleanup(): Promise<void> {
    await fs.rm(this.path, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Comfortably longer than any render may run (the job type's maximum
 * runtime is 45 minutes), so a directory this old cannot belong to an
 * attempt that is still alive.
 */
export const ABANDONED_ATTEMPT_DIR_AGE_MS = 6 * 60 * 60 * 1000;

/** Best effort: removes OTHER attempt directories of the same job that are old enough to be provably dead. Never throws. */
export async function removeAbandonedAttemptDirs(workspaceDir: string, jobPrefix: string, keep: string, now: number = Date.now()): Promise<void> {
  try {
    for (const name of await fs.readdir(workspaceDir)) {
      if (!name.startsWith(jobPrefix)) continue;
      const candidate = join(workspaceDir, name);
      if (candidate === keep) continue;
      const stat = await fs.stat(candidate).catch(() => null);
      if (stat && now - stat.mtimeMs > ABANDONED_ATTEMPT_DIR_AGE_MS) await fs.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch {
    // Housekeeping only — a failure here must never fail a render.
  }
}

export function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64) || "unknown";
}

export function sanitizeFilename(value: string): string {
  const cleaned = value
    .replace(/[/\\]/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, "_") // collapse any ".." run (path-traversal defense in depth)
    .replace(/^[._-]+/, "_") // no leading dot/dash/underscore run
    .slice(0, 128);
  return cleaned || "asset";
}
