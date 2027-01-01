import { PermanentProcessorError } from "@myev/shared";
import type { PrismaService } from "../prisma/prisma.service";

export const JOB_WORKSPACE_MISMATCH = "JOB_WORKSPACE_MISMATCH";

/**
 * Audit remediation — tenant binding for processors.
 *
 * A job payload only carries a public id (or a workspace public id), and
 * processors loaded the domain row it names with no workspace filter:
 * whichever row the payload pointed at was executed, with that row's
 * workspace's Knowledge Pack / credentials / storage. The BackgroundJob
 * row is the one thing in an execution whose workspace was stamped by
 * the server at enqueue time, so it is the authority: the domain row a
 * processor is about to act on must belong to the same workspace, or the
 * job fails permanently (retrying can never make it right).
 *
 * Enforced whenever the BackgroundJob is workspace-owned — which is
 * every job created by a workspace-scoped request, a workspace schedule,
 * or another workspace job. A platform-scoped BackgroundJob
 * (`workspaceId` NULL, creatable only through the platform-level
 * surfaces) is not bound to any one tenant and is not restricted here;
 * neither is a call with an id that names no BackgroundJob row at all,
 * which the engine can never produce (it only invokes a handler for the
 * row it has just moved to RUNNING).
 */
export async function assertJobWorkspaceBinding(prisma: Pick<PrismaService, "backgroundJob">, backgroundJobId: string, domainWorkspaceId: string): Promise<void> {
  const backgroundJob = await prisma.backgroundJob.findUnique({ where: { id: backgroundJobId }, select: { workspaceId: true } });
  if (!backgroundJob || backgroundJob.workspaceId === null) return;
  if (backgroundJob.workspaceId !== domainWorkspaceId) {
    throw new PermanentProcessorError(JOB_WORKSPACE_MISMATCH, "This job does not belong to the workspace of the record it refers to.");
  }
}
