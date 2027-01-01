import { PUBLISHING_DISPATCH_LOST } from "@myev/shared";
import { publishingExecuteIdempotencyKey, PublishingDispatchService } from "./publishing-dispatch.service";
import { PUBLISHING_QUEUED_UNDISPATCHED_AFTER_MS, PUBLISHING_SCHEDULE_OVERDUE_AFTER_MS, PublishingStaleTargetSweeper } from "./publishing-stale-target.sweeper";
import { FakePublishingPrisma } from "./testing/fake-publishing-prisma";

const silentLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };

function setup() {
  const prisma = new FakePublishingPrisma();
  const workspace = prisma.seedWorkspace();
  const queue = { add: jest.fn(async () => undefined) };
  const dispatch = new PublishingDispatchService(prisma as never, queue as never);
  const execution = { recoverInterruptedExecution: jest.fn(async () => "recovered") };
  const sweeper = new PublishingStaleTargetSweeper(prisma as never, execution as never, dispatch, { get: () => ["PUBLISHING"] } as never, silentLogger as never);

  const seedScheduled = (scheduledFor: Date, overrides: Record<string, unknown> = {}) => {
    const target = prisma.seedTarget(workspace.id, { status: "SCHEDULED", ...overrides });
    prisma.publication.rows.find((row) => row.id === target.publicationId)!.scheduledFor = scheduledFor;
    const schedule = prisma.scheduledJob.insert({
      workspaceId: workspace.id,
      jobType: "publishing.dispatch.v1",
      enabled: true,
      payloadMetadata: { workspacePublicId: workspace.publicId, publicationTargetPublicId: target.publicId },
    });
    return { target, schedule };
  };
  return { prisma, workspace, queue, dispatch, sweeper, seedScheduled };
}

describe("PublishingDispatchService.dispatchScheduledTarget (audit remediation)", () => {
  it("claims SCHEDULED -> QUEUED, disables the one-off schedule and enqueues the execute job — exactly once", async () => {
    const t = setup();
    const { target, schedule } = t.seedScheduled(new Date());

    expect(await t.dispatch.dispatchScheduledTarget(t.workspace.publicId, target.publicId)).toEqual({ dispatched: true });
    expect(await t.dispatch.dispatchScheduledTarget(t.workspace.publicId, target.publicId)).toEqual({ dispatched: false });

    expect(target.status).toBe("QUEUED");
    expect(schedule.enabled).toBe(false);
    expect(t.prisma.backgroundJob.rows).toHaveLength(1);
    expect(t.prisma.backgroundJob.rows[0]).toMatchObject({ jobType: "publishing.execute.v1", workspaceId: t.workspace.id, idempotencyKey: publishingExecuteIdempotencyKey(target.publicId, 0) });
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });

  it("a database error during the claim leaves the target SCHEDULED with its schedule STILL ENABLED (it used to be disabled first)", async () => {
    const t = setup();
    const { target, schedule } = t.seedScheduled(new Date());
    t.prisma.backgroundJob.failWrites = 1;

    await expect(t.dispatch.dispatchScheduledTarget(t.workspace.publicId, target.publicId)).rejects.toThrow();

    expect(target.status).toBe("SCHEDULED");
    expect(schedule.enabled).toBe(true);
    expect(t.queue.add).not.toHaveBeenCalled();

    // The retried dispatch job then succeeds.
    expect(await t.dispatch.dispatchScheduledTarget(t.workspace.publicId, target.publicId)).toEqual({ dispatched: true });
    expect(target.status).toBe("QUEUED");
  });

  it("a failed queue add after the commit does not throw and leaves the execute job QUEUED for reconciliation (not FAILED behind a QUEUED target)", async () => {
    const t = setup();
    const { target } = t.seedScheduled(new Date());
    t.queue.add.mockRejectedValueOnce(new Error("redis down"));

    expect(await t.dispatch.dispatchScheduledTarget(t.workspace.publicId, target.publicId)).toEqual({ dispatched: true });

    expect(target.status).toBe("QUEUED");
    expect(t.prisma.backgroundJob.rows).toHaveLength(1);
    // The row is created with the schema default status (QUEUED); nothing moved it to FAILED.
    expect(t.prisma.backgroundJob.rows[0].status).toBeUndefined();
    expect(t.prisma.backgroundJob.rows[0].errorCode).toBeUndefined();
  });

  it.each(["FAILED", "PUBLISHED", "CANCELLED", "QUEUED", "PUBLISHING"])("never dispatches a %s target — a leftover schedule is just switched off", async (status) => {
    const t = setup();
    const { target, schedule } = t.seedScheduled(new Date(), { status });

    expect(await t.dispatch.dispatchScheduledTarget(t.workspace.publicId, target.publicId)).toEqual({ dispatched: false });

    expect(target.status).toBe(status);
    expect(schedule.enabled).toBe(false);
    expect(t.prisma.backgroundJob.rows).toHaveLength(0);
  });
});

describe("PublishingStaleTargetSweeper (audit remediation)", () => {
  const overdue = () => new Date(Date.now() - PUBLISHING_SCHEDULE_OVERDUE_AFTER_MS - 60_000);

  it("dispatches a target still SCHEDULED well past its scheduled time (the schedule occurrence was missed)", async () => {
    const t = setup();
    const { target, schedule } = t.seedScheduled(overdue());
    // What a claimed-then-lost occurrence looks like: nextRunAt already a year ahead.
    schedule.nextRunAt = new Date(Date.now() + 364 * 86_400_000);

    await t.sweeper.sweep();

    expect(target.status).toBe("QUEUED");
    expect(schedule.enabled).toBe(false);
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });

  it("leaves a SCHEDULED target alone while it is not yet overdue (future, or inside the grace period)", async () => {
    const t = setup();
    const future = t.seedScheduled(new Date(Date.now() + 3_600_000));
    const justDue = t.seedScheduled(new Date(Date.now() - 30_000));

    await t.sweeper.sweep();

    expect(future.target.status).toBe("SCHEDULED");
    expect(justDue.target.status).toBe("SCHEDULED");
    expect(future.schedule.enabled).toBe(true);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it("a failed overdue dispatch is retried on the next sweep, never dropped", async () => {
    const t = setup();
    const { target } = t.seedScheduled(overdue());
    t.prisma.backgroundJob.failWrites = 1;

    await t.sweeper.sweep();
    expect(target.status).toBe("SCHEDULED");

    await t.sweeper.sweep();
    expect(target.status).toBe("QUEUED");
  });

  describe("QUEUED targets with no live execution job", () => {
    const longQueued = () => new Date(Date.now() - PUBLISHING_QUEUED_UNDISPATCHED_AFTER_MS - 60_000);
    const seedJob = (t: ReturnType<typeof setup>, target: { publicId: string }, generation: number, status: string, workspaceId = t.workspace.id) =>
      t.prisma.backgroundJob.insert({ workspaceId, jobType: "publishing.execute.v1", status, idempotencyKey: publishingExecuteIdempotencyKey(target.publicId, generation) });

    it("moves it to FAILED / PUBLISHING_DISPATCH_LOST with a history row, so it can be retried", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "QUEUED", updatedAt: longQueued() });
      seedJob(t, target, 0, "FAILED");

      expect(await t.sweeper.sweep()).toBe(1);

      expect(target.status).toBe("FAILED");
      expect(target.lastErrorCode).toBe(PUBLISHING_DISPATCH_LOST);
      expect(t.prisma.publishAttempt.rows).toEqual([expect.objectContaining({ publicationTargetId: target.id, fromStatus: "QUEUED", toStatus: "FAILED" })]);
    });

    it.each(["QUEUED", "RUNNING"])("leaves it alone while its current-generation job is %s, however long that takes", async (status) => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "QUEUED", retryCount: 2, updatedAt: new Date(Date.now() - 86_400_000) });
      seedJob(t, target, 2, status);

      expect(await t.sweeper.sweep()).toBe(0);
      expect(target.status).toBe("QUEUED");
    });

    it("does not count a live job of an EARLIER generation, or another workspace's job with the same key", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "QUEUED", retryCount: 1, updatedAt: longQueued() });
      seedJob(t, target, 0, "RUNNING");
      seedJob(t, target, 1, "QUEUED", t.prisma.seedWorkspace().id);

      expect(await t.sweeper.sweep()).toBe(1);
      expect(target.status).toBe("FAILED");
    });

    it("leaves a recently QUEUED target alone (the commit -> enqueue window)", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "QUEUED", updatedAt: new Date() });

      expect(await t.sweeper.sweep()).toBe(0);
      expect(target.status).toBe("QUEUED");
    });
  });
});
