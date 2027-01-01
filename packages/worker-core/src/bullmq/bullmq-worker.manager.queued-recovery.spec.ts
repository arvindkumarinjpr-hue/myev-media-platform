import { BullMqWorkerManager, QUEUED_ORPHAN_ERROR_CODE } from "./bullmq-worker.manager";

/**
 * Audit remediation — BullMqWorkerManager.recoverUndeliveredQueuedJob: a
 * background_jobs row stuck QUEUED with no BullMQ job behind it must end
 * up either re-added to its queue or visibly FAILED; a row whose BullMQ
 * job is merely waiting must be left alone. Redis and Postgres are
 * replaced by minimal in-memory stand-ins.
 */
type Row = { id: string; status: string; attempts: number; queueName: string; jobType: string; payloadMetadata: object; updatedAt: Date; errorCode?: string };

function setup(row: Partial<Row> = {}) {
  const job: Row = { id: "job-1", status: "QUEUED", attempts: 0, queueName: "AI", jobType: "ai.execute.v1", payloadMetadata: { aiJobPublicId: "x" }, updatedAt: new Date(0), ...row };
  const history: { fromStatus: string | null; toStatus: string; detail?: unknown }[] = [];
  const redis = new Map<string, string>(); // BullMQ job id -> state
  let failNextAdd = false;

  const prisma = {
    backgroundJobHistory: {
      count: jest.fn(async ({ where }: { where: { fromStatus: string; toStatus: string } }) => history.filter((h) => h.fromStatus === where.fromStatus && h.toStatus === where.toStatus).length),
      create: jest.fn(async ({ data }: { data: { fromStatus: string; toStatus: string; detail?: unknown } }) => history.push(data)),
    },
    backgroundJob: {
      updateMany: jest.fn(async ({ where, data }: { where: { status: string; attempts: number }; data: Partial<Row> }) => {
        if (job.status !== where.status || job.attempts !== where.attempts) return { count: 0 };
        Object.assign(job, data);
        return { count: 1 };
      }),
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
  };
  const queue = {
    getJob: jest.fn(async (id: string) => (redis.has(id) ? { getState: async () => redis.get(id) } : undefined)),
    add: jest.fn(async (_name: string, _data: object, opts: { jobId: string }) => {
      if (failNextAdd) {
        failNextAdd = false;
        throw new Error("redis down");
      }
      redis.set(opts.jobId, "waiting");
    }),
  };

  const manager = new BullMqWorkerManager({ get: () => undefined } as never, {} as never, {} as never, prisma as never, {} as never, { error: jest.fn(), warn: jest.fn(), info: jest.fn() } as never);
  (manager as unknown as { connection: object }).connection = {};
  (manager as unknown as { queues: Map<string, unknown> }).queues.set("AI", queue);

  return {
    job,
    history,
    redis,
    queue,
    recover: () => manager.recoverUndeliveredQueuedJob({ ...job } as never),
    recoverSnapshot: (snapshot: Row) => manager.recoverUndeliveredQueuedJob(snapshot as never),
    failNextAdd: () => {
      failNextAdd = true;
    },
  };
}

describe("BullMqWorkerManager.recoverUndeliveredQueuedJob (audit remediation)", () => {
  it("re-adds a QUEUED row that has no BullMQ job at all, under a fresh deterministic id", async () => {
    const t = setup();

    expect(await t.recover()).toBe("requeued");

    expect(t.queue.add).toHaveBeenCalledWith("ai.execute.v1", { aiJobPublicId: "x" }, expect.objectContaining({ jobId: "job-1#requeue0", attempts: 1 }));
    expect(t.history).toEqual([expect.objectContaining({ fromStatus: "QUEUED", toStatus: "QUEUED" })]);
    // `updatedAt` was bumped, restarting the reconciler's age threshold for this row.
    expect(t.job.updatedAt.getTime()).toBeGreaterThan(0);
    expect(t.job.status).toBe("QUEUED");
  });

  it.each(["waiting", "delayed", "active", "prioritized", "waiting-children"])("leaves the row alone while its BullMQ job is %s", async (state) => {
    const t = setup();
    t.redis.set("job-1", state);

    expect(await t.recover()).toBe("pending");
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.history).toHaveLength(0);
  });

  it("recognises a pending automatic-retry job (<id>#retry<attempts>) as the row's live delivery", async () => {
    const t = setup({ attempts: 2 });
    t.redis.set("job-1", "failed"); // the original delivery, finished
    t.redis.set("job-1#retry2", "delayed"); // waiting out its backoff

    expect(await t.recover()).toBe("pending");
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "unknown"])("treats a finished BullMQ job (%s) as no delivery and re-adds", async (state) => {
    const t = setup();
    t.redis.set("job-1", state);

    expect(await t.recover()).toBe("requeued");
    expect(t.redis.get("job-1#requeue0")).toBe("waiting");
  });

  it("does not re-add again while its own previous re-add is still pending", async () => {
    const t = setup();
    await t.recover();

    expect(await t.recover()).toBe("pending");
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });

  it("a failed re-add is not lost: the next pass uses the next id", async () => {
    const t = setup();
    t.failNextAdd();
    await expect(t.recover()).rejects.toThrow("redis down");

    expect(await t.recover()).toBe("requeued");
    expect(t.redis.get("job-1#requeue1")).toBe("waiting");
  });

  it("dead-letters, visibly, after three re-adds that never led to a pickup — and never re-adds again", async () => {
    const t = setup();
    for (let i = 0; i < 3; i += 1) {
      expect(await t.recover()).toBe("requeued");
      t.redis.set(`job-1#requeue${i}`, "failed"); // delivered to nobody / removed
    }

    expect(await t.recover()).toBe("dead-lettered");

    expect(t.job.status).toBe("FAILED");
    expect(t.job.errorCode).toBe(QUEUED_ORPHAN_ERROR_CODE);
    expect(t.history[t.history.length - 1]).toMatchObject({ fromStatus: "QUEUED", toStatus: "FAILED" });
    expect(t.queue.add).toHaveBeenCalledTimes(3);
  });

  it("never touches a row a worker picked up after the reconciler read it (guarded on QUEUED + attempts)", async () => {
    const t = setup();
    // The reconciler's snapshot still says QUEUED; the live row has moved on.
    const snapshot = { ...t.job };
    t.job.status = "RUNNING";

    expect(await t.recoverSnapshot(snapshot)).toBe("conflict");
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.job.status).toBe("RUNNING");
  });
});
