import { promises as fs } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { ABANDONED_ATTEMPT_DIR_AGE_MS, RenderTempDir, sanitizeFilename, sanitizeId } from "./render-temp";

describe("render-temp path hardening (checkpoint §28)", () => {
  it("sanitizeId strips everything but [A-Za-z0-9-] and bounds length", () => {
    expect(sanitizeId("../../etc/passwd")).toBe("etcpasswd");
    expect(sanitizeId("abc-123-DEF")).toBe("abc-123-DEF");
    expect(sanitizeId("")).toBe("unknown");
    expect(sanitizeId("x".repeat(200)).length).toBe(64);
  });

  it("sanitizeFilename removes traversal + separators and leading dots", () => {
    expect(sanitizeFilename("../../../secret.mp4")).not.toMatch(/\.\.|\//);
    expect(sanitizeFilename("scene-1.png")).toBe("scene-1.png");
    expect(sanitizeFilename("/abs/path")).toBe("_abs_path");
    expect(sanitizeFilename("...hidden")).toMatch(/^_/);
    expect(sanitizeFilename("")).toBe("asset");
    expect(sanitizeFilename("a b*c?.png")).toBe("a_b_c_.png");
  });
});

describe("RenderTempDir per-attempt isolation (audit remediation)", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "render-temp-spec-"));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("two attempts of the SAME job get different directories, and one's cleanup leaves the other's files alone", async () => {
    const first = await RenderTempDir.create(root, "job-1", "ws-1");
    const second = await RenderTempDir.create(root, "job-1", "ws-1");
    expect(first.path).not.toBe(second.path);
    expect(dirname(first.path)).toBe(dirname(second.path));

    await fs.writeFile(second.file("out.mp4"), "second attempt output");
    await first.cleanup();

    await expect(fs.readFile(second.file("out.mp4"), "utf8")).resolves.toBe("second attempt output");
    await expect(fs.stat(first.path)).rejects.toThrow();
  });

  it("removes an abandoned directory of the same job once it is provably dead, but not a recent one or another job's", async () => {
    const crashed = await RenderTempDir.create(root, "job-1", "ws-1");
    const otherJob = await RenderTempDir.create(root, "job-2", "ws-1");
    const longAgo = new Date(Date.now() - ABANDONED_ATTEMPT_DIR_AGE_MS - 60_000);
    await fs.utimes(crashed.path, longAgo, longAgo);
    await fs.utimes(otherJob.path, longAgo, longAgo);
    const recent = await RenderTempDir.create(root, "job-1", "ws-1");

    await RenderTempDir.create(root, "job-1", "ws-1");

    await expect(fs.stat(crashed.path)).rejects.toThrow();
    await expect(fs.stat(recent.path)).resolves.toBeDefined();
    await expect(fs.stat(otherJob.path)).resolves.toBeDefined();
  });
});
