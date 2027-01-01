import { PermanentProcessorError } from "@myev/shared";
import { assertJobWorkspaceBinding, JOB_WORKSPACE_MISMATCH } from "./job-workspace-binding";

function prismaWith(row: { workspaceId: string | null } | null) {
  return { backgroundJob: { findUnique: jest.fn(async () => row) } } as never;
}

describe("assertJobWorkspaceBinding (audit remediation)", () => {
  it("passes when the BackgroundJob belongs to the domain row's workspace", async () => {
    await expect(assertJobWorkspaceBinding(prismaWith({ workspaceId: "ws-a" }), "job-1", "ws-a")).resolves.toBeUndefined();
  });

  it("fails PERMANENTLY when the BackgroundJob belongs to a different workspace", async () => {
    const failure = await assertJobWorkspaceBinding(prismaWith({ workspaceId: "ws-a" }), "job-1", "ws-b").catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PermanentProcessorError);
    expect((failure as PermanentProcessorError).errorCode).toBe(JOB_WORKSPACE_MISMATCH);
  });

  it("does not restrict a platform-scoped BackgroundJob (workspaceId NULL) or an id with no row", async () => {
    await expect(assertJobWorkspaceBinding(prismaWith({ workspaceId: null }), "job-1", "ws-b")).resolves.toBeUndefined();
    await expect(assertJobWorkspaceBinding(prismaWith(null), "job-1", "ws-b")).resolves.toBeUndefined();
  });
});
