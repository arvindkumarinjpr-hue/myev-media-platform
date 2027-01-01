import {
  PUBLISHING_CHECKPOINT_CLEARED_TYPE,
  PublishingProviderPermanentError,
  PublishingProviderRetryableError,
  type PublishingChannelProvider,
  type PublishingExecutionCallbacks,
  type PublishingPublishInput,
  type PublishingPublishResult,
} from "@myev/shared";
import {
  PUBLISHING_COMPLETION_WRITE_FAILED,
  PUBLISHING_EXECUTION_HEARTBEAT_INTERVAL_MS,
  PUBLISHING_EXECUTION_INTERRUPTED,
  PUBLISHING_EXECUTION_PREPARATION_FAILED,
  PUBLISHING_EXECUTION_STALE_AFTER_MS,
  PUBLISHING_EXECUTION_SUPERSEDED,
  PUBLISHING_EXECUTION_TIMED_OUT,
  PublishingExecutionService,
} from "./publishing-execution.service";
import { FakePublishingPrisma } from "./testing/fake-publishing-prisma";

type PublishFn = (input: PublishingPublishInput, callbacks: PublishingExecutionCallbacks) => Promise<PublishingPublishResult>;

/** "Encryption" that is reversible and inspectable — the real crypto boundary has its own tests; these tests are about which checkpoint a retry is handed. */
const fakeCrypto = {
  encrypt: (detail: Record<string, unknown>) => ({ ciphertext: JSON.stringify(detail), nonce: "n", authTag: "t", keyVersion: 1 }),
  decrypt: (envelope: { ciphertext: string }) => JSON.parse(envelope.ciphertext) as Record<string, unknown>,
};

function setup(channelType: "FACEBOOK" | "YOUTUBE" | "WORDPRESS" = "FACEBOOK") {
  const prisma = new FakePublishingPrisma();
  const workspace = prisma.seedWorkspace();
  const calls: PublishingPublishInput[] = [];
  let publish: PublishFn = async () => ({ externalContentId: "ext-1" });

  const provider = {
    channelType,
    publish: (input: PublishingPublishInput, _credential: Record<string, unknown>, callbacks: PublishingExecutionCallbacks) => {
      calls.push(input);
      return publish(input, callbacks);
    },
  } as unknown as PublishingChannelProvider;

  const readiness = { evaluateReadiness: jest.fn(async () => ({ ready: true, blockingReasons: [], metadata: { caption: "hello" }, resolvedArtifact: { mediaAssetPublicId: "asset-1" } })) };
  const resolver = {
    resolveChannelContext: jest.fn(async () => ({ channelType, provider })),
    withDecryptedCredential: jest.fn(async (_ws: string, _account: string, fn: (credential: Record<string, unknown>) => Promise<unknown>) => fn({})),
    persistRefreshedCredential: jest.fn(async () => undefined),
  };
  const mediaReaderService = { createReader: () => ({ headObject: async () => ({ sizeBytes: 4 }), readRange: async () => Buffer.alloc(4) }) };

  const service = new PublishingExecutionService(prisma as never, resolver as never, readiness as never, mediaReaderService as never, fakeCrypto as never);
  return {
    prisma,
    workspace,
    service,
    calls,
    readiness,
    setPublish: (fn: PublishFn) => {
      publish = fn;
    },
    transitions: (targetId: string) => prisma.publishAttempt.rows.filter((row) => row.publicationTargetId === targetId).map((row) => `${row.fromStatus}->${row.toStatus}`),
    seedCheckpoint: (targetId: string, detail: Record<string, unknown>, checkpointType = "FACEBOOK_PAGE_POST_ATTEMPT") =>
      prisma.publishAttempt.insert({ publicationTargetId: targetId, fromStatus: "PUBLISHING", toStatus: "PUBLISHING", occurredAt: new Date(Date.now() - 600_000), detail: { checkpointType, encrypted: fakeCrypto.encrypt(detail) } }),
  };
}

describe("PublishingExecutionService (audit remediation)", () => {
  it("QUEUED -> PUBLISHING -> PUBLISHED on success", async () => {
    const t = setup();
    const target = t.prisma.seedTarget(t.workspace.id);

    const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

    expect(outcome).toEqual({ kind: "success", externalContentId: "ext-1", externalUrl: undefined });
    expect(target.status).toBe("PUBLISHED");
    expect(t.transitions(target.id)).toEqual(["QUEUED->PUBLISHING", "PUBLISHING->PUBLISHED"]);
  });

  describe("Facebook checkpoints", () => {
    it("hands a SOCIAL_POST_ATTEMPTED marker to the provider instead of dying with PUBLISHING_CHECKPOINT_UNRECOVERABLE", async () => {
      const t = setup("FACEBOOK");
      const target = t.prisma.seedTarget(t.workspace.id, { status: "FAILED", retryCount: 0 });
      t.seedCheckpoint(target.id, { phase: "SOCIAL_POST_ATTEMPTED" });
      t.setPublish(async (input) => {
        // What the real provider does with this marker.
        if ((input.priorCheckpoint as { phase?: string } | undefined)?.phase === "SOCIAL_POST_ATTEMPTED") throw new PublishingProviderPermanentError("FACEBOOK_PUBLISH_OUTCOME_UNKNOWN", "outcome unknown");
        return { externalContentId: "never" };
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome).toMatchObject({ kind: "permanent", errorCode: "FACEBOOK_PUBLISH_OUTCOME_UNKNOWN" });
      expect(target.lastErrorCode).toBe("FACEBOOK_PUBLISH_OUTCOME_UNKNOWN");
      expect(t.calls[0].priorCheckpoint).toEqual({ phase: "SOCIAL_POST_ATTEMPTED" });
    });

    it("still refuses a checkpoint of the wrong shape (an Instagram payload under the Facebook type)", async () => {
      const t = setup("FACEBOOK");
      const target = t.prisma.seedTarget(t.workspace.id);
      t.seedCheckpoint(target.id, { containerId: "ig-1" });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome).toMatchObject({ kind: "permanent", errorCode: "PUBLISHING_CHECKPOINT_UNRECOVERABLE" });
      expect(t.calls).toHaveLength(0);
    });

    it("a CHECKPOINT_CLEARED marker newer than the checkpoint makes the retry start fresh (operator confirmed 'not published')", async () => {
      const t = setup("FACEBOOK");
      const target = t.prisma.seedTarget(t.workspace.id);
      t.seedCheckpoint(target.id, { phase: "PAGE_POST_ATTEMPTED", uploadSessionId: "sess-1" });
      t.prisma.publishAttempt.insert({ publicationTargetId: target.id, fromStatus: "PUBLISHING", toStatus: "PUBLISHING", occurredAt: new Date(Date.now() - 60_000), detail: { checkpointType: PUBLISHING_CHECKPOINT_CLEARED_TYPE, reason: "manual_reconciliation_confirmed_not_published" } });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome.kind).toBe("success");
      expect(t.calls[0].priorCheckpoint).toBeUndefined();
    });

    it("a checkpoint saved AFTER a cleared marker is honoured again", async () => {
      const t = setup("FACEBOOK");
      const target = t.prisma.seedTarget(t.workspace.id);
      t.prisma.publishAttempt.insert({ publicationTargetId: target.id, fromStatus: "PUBLISHING", toStatus: "PUBLISHING", occurredAt: new Date(Date.now() - 900_000), detail: { checkpointType: PUBLISHING_CHECKPOINT_CLEARED_TYPE } });
      t.seedCheckpoint(target.id, { phase: "SOCIAL_POST_ATTEMPTED" });

      await t.service.execute(t.workspace.publicId, target.publicId);

      expect(t.calls[0].priorCheckpoint).toEqual({ phase: "SOCIAL_POST_ATTEMPTED" });
    });

    it("provider clearCheckpoint() after a definite rejection lets the automatic retry proceed without the marker", async () => {
      const t = setup("FACEBOOK");
      const target = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async (_input, callbacks) => {
        await callbacks.saveCheckpoint({ phase: "SOCIAL_POST_ATTEMPTED" });
        await callbacks.clearCheckpoint?.();
        throw new PublishingProviderRetryableError("META_RATE_LIMITED", "rate limited");
      });
      const first = await t.service.execute(t.workspace.publicId, target.publicId);
      expect(first).toMatchObject({ kind: "retryable", errorCode: "META_RATE_LIMITED" });

      t.setPublish(async () => ({ externalContentId: "ext-2" }));
      const second = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(second.kind).toBe("success");
      expect(t.calls[1].priorCheckpoint).toBeUndefined();
      expect(target.status).toBe("PUBLISHED");
      expect(target.retryCount).toBe(1);
    });
  });

  describe("fenced terminal writes", () => {
    /** Simulates "this execution was declared dead and a new generation took over" while the provider call is still in flight. */
    function supersede(target: Record<string, unknown>): void {
      target.status = "PUBLISHING";
      target.retryCount = (target.retryCount as number) + 1;
    }

    it("a superseded execution that then SUCCEEDS does not overwrite the execution that replaced it", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        supersede(target);
        return { externalContentId: "late" };
      });

      await t.service.execute(t.workspace.publicId, target.publicId);

      expect(target.status).toBe("PUBLISHING");
      expect(target.retryCount).toBe(1);
      expect(target.externalContentId).toBeNull();
      expect(t.transitions(target.id)).toEqual(["QUEUED->PUBLISHING"]);
    });

    it("a superseded execution that then FAILS cannot turn the newer execution's PUBLISHED into FAILED", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        target.status = "PUBLISHED";
        target.retryCount = 1;
        throw new PublishingProviderRetryableError("META_NETWORK_ERROR", "network");
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      // Permanent, so the job that drove the stale execution is not retried on top of the newer one.
      expect(outcome).toMatchObject({ kind: "permanent", errorCode: PUBLISHING_EXECUTION_SUPERSEDED });
      expect(target.status).toBe("PUBLISHED");
      expect(target.lastErrorCode).toBeNull();
    });

    it("a superseded execution cannot write checkpoints, which also stops it before its next provider step", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      let reachedNonIdempotentCall = false;
      t.setPublish(async (_input, callbacks) => {
        supersede(target);
        await callbacks.saveCheckpoint({ phase: "SOCIAL_POST_ATTEMPTED" });
        reachedNonIdempotentCall = true;
        return { externalContentId: "dup" };
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(reachedNonIdempotentCall).toBe(false);
      expect(outcome).toMatchObject({ kind: "permanent", errorCode: PUBLISHING_EXECUTION_SUPERSEDED });
      expect(t.prisma.publishAttempt.rows.filter((row) => row.fromStatus === "PUBLISHING" && row.toStatus === "PUBLISHING")).toHaveLength(0);
    });

    it("an execution the sweeper declared interrupted but which did finish is recorded PUBLISHED (same generation, nobody retried yet)", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        target.status = "FAILED";
        target.lastErrorCode = PUBLISHING_EXECUTION_INTERRUPTED;
        return { externalContentId: "ext-late" };
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome.kind).toBe("success");
      expect(target.status).toBe("PUBLISHED");
      expect(target.externalContentId).toBe("ext-late");
      expect(target.lastErrorCode).toBeNull();
    });

    it("...but not once a retry has claimed the next generation, and not when the target failed for any other reason", async () => {
      const t = setup();
      const retried = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        retried.status = "FAILED";
        retried.lastErrorCode = PUBLISHING_EXECUTION_INTERRUPTED;
        retried.retryCount = 1;
        return { externalContentId: "x" };
      });
      await t.service.execute(t.workspace.publicId, retried.publicId);
      expect(retried.status).toBe("FAILED");

      const cancelled = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        cancelled.status = "CANCELLED";
        return { externalContentId: "y" };
      });
      await t.service.execute(t.workspace.publicId, cancelled.publicId);
      expect(cancelled.status).toBe("CANCELLED");
    });
  });

  describe("a database error after a successful external publish", () => {
    it("is retried in place and, if it recovers, recorded as PUBLISHED — the provider is called once", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        t.prisma.publicationTarget.failWrites = 1;
        return { externalContentId: "ext-1" };
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome.kind).toBe("success");
      expect(target.status).toBe("PUBLISHED");
      expect(t.calls).toHaveLength(1);
    });

    it("is NEVER reported as a retryable provider failure (which would publish the content again)", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.setPublish(async () => {
        t.prisma.publicationTarget.failWrites = 3;
        return { externalContentId: "ext-1" };
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome).toMatchObject({ kind: "permanent", errorCode: PUBLISHING_COMPLETION_WRITE_FAILED });
      // Left PUBLISHING for the stale sweeper — not FAILED/retryable.
      expect(target.status).toBe("PUBLISHING");
      expect(target.lastErrorCode).toBeNull();
      expect(t.calls).toHaveLength(1);
    }, 10_000);
  });

  describe("the window between the claim and the provider call", () => {
    it("releases the target (PUBLISHING -> FAILED, retryable) when preparation throws, instead of leaving it PUBLISHING", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.readiness.evaluateReadiness.mockRejectedValueOnce(new Error("connection reset"));

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome).toMatchObject({ kind: "retryable", errorCode: PUBLISHING_EXECUTION_PREPARATION_FAILED });
      expect(target.status).toBe("FAILED");
      expect(target.lastErrorCode).toBe(PUBLISHING_EXECUTION_PREPARATION_FAILED);
      expect(t.calls).toHaveLength(0);

      // ...and the job's automatic retry goes through the normal FAILED -> QUEUED path.
      const retried = await t.service.execute(t.workspace.publicId, target.publicId);
      expect(retried.kind).toBe("success");
      expect(t.transitions(target.id)).toEqual(["QUEUED->PUBLISHING", "PUBLISHING->FAILED", "FAILED->QUEUED", "QUEUED->PUBLISHING", "PUBLISHING->PUBLISHED"]);
    });

    it("still answers 'retryable' when the release write fails too (the stale sweeper then recovers the target)", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      t.readiness.evaluateReadiness.mockImplementationOnce(async () => {
        t.prisma.publicationTarget.failWrites = 1;
        throw new Error("connection reset");
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId);

      expect(outcome).toMatchObject({ kind: "retryable", errorCode: PUBLISHING_EXECUTION_PREPARATION_FAILED });
      expect(target.status).toBe("PUBLISHING");
    });
  });

  describe("liveness", () => {
    const old = () => new Date(Date.now() - PUBLISHING_EXECUTION_STALE_AFTER_MS - 60_000);

    it("a PUBLISHING target whose heartbeat is fresh is 'in progress' even with no recent PublishAttempt row (a long upload)", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "PUBLISHING", updatedAt: new Date() });
      t.prisma.publishAttempt.insert({ publicationTargetId: target.id, fromStatus: "QUEUED", toStatus: "PUBLISHING", occurredAt: old() });

      expect(await t.service.recoverInterruptedExecution(target.id, new Date())).toBe("in_progress");
      expect(await t.service.execute(t.workspace.publicId, target.publicId)).toMatchObject({ kind: "retryable", errorCode: "PUBLISHING_EXECUTION_IN_PROGRESS" });
      expect(target.status).toBe("PUBLISHING");
    });

    it("a PUBLISHING target with neither a fresh heartbeat nor a fresh attempt row is recovered to FAILED", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "PUBLISHING", updatedAt: old() });
      t.prisma.publishAttempt.insert({ publicationTargetId: target.id, fromStatus: "QUEUED", toStatus: "PUBLISHING", occurredAt: old() });

      expect(await t.service.recoverInterruptedExecution(target.id, new Date())).toBe("recovered");
      expect(target.status).toBe("FAILED");
      expect(target.lastErrorCode).toBe(PUBLISHING_EXECUTION_INTERRUPTED);
    });

    it("a target that is no longer PUBLISHING is never touched", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id, { status: "PUBLISHED", updatedAt: old() });
      expect(await t.service.recoverInterruptedExecution(target.id, new Date())).toBe("lost_race");
      expect(target.status).toBe("PUBLISHED");
    });

    it("heartbeats while the provider call runs, and stops once the engine aborts the execution", async () => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
      try {
        const t = setup();
        const target = t.prisma.seedTarget(t.workspace.id);
        let finish!: (result: PublishingPublishResult) => void;
        t.setPublish(() => new Promise<PublishingPublishResult>((resolve) => (finish = resolve)));
        const controller = new AbortController();
        const flush = () => new Promise((resolve) => setImmediate(resolve));

        const running = t.service.execute(t.workspace.publicId, target.publicId, { signal: controller.signal });
        await flush();
        expect(target.status).toBe("PUBLISHING");

        const stale = new Date(Date.now() - PUBLISHING_EXECUTION_STALE_AFTER_MS - 1);
        target.updatedAt = stale;
        jest.advanceTimersByTime(PUBLISHING_EXECUTION_HEARTBEAT_INTERVAL_MS);
        await flush();
        expect((target.updatedAt as Date).getTime()).toBeGreaterThan(stale.getTime());

        controller.abort();
        target.updatedAt = stale;
        jest.advanceTimersByTime(PUBLISHING_EXECUTION_HEARTBEAT_INTERVAL_MS * 3);
        await flush();
        expect(target.updatedAt).toBe(stale);

        finish({ externalContentId: "ext-1" });
        await running;
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("engine abort", () => {
    it("does not call the provider when the execution is already aborted, and fails the target retryably", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      const controller = new AbortController();
      controller.abort();

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId, { signal: controller.signal });

      expect(outcome).toMatchObject({ kind: "retryable", errorCode: PUBLISHING_EXECUTION_TIMED_OUT });
      expect(target.status).toBe("FAILED");
      expect(t.calls).toHaveLength(0);
    });

    it("stops a chunked upload at the next media read once aborted", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      const controller = new AbortController();
      let chunksRead = 0;
      t.setPublish(async (_input, callbacks) => {
        await callbacks.mediaReader!.readRange("asset-1", 0, 3);
        chunksRead += 1;
        controller.abort();
        await callbacks.mediaReader!.readRange("asset-1", 4, 7);
        chunksRead += 1;
        return { externalContentId: "never" };
      });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId, { signal: controller.signal });

      expect(chunksRead).toBe(1);
      expect(outcome).toMatchObject({ kind: "retryable", errorCode: PUBLISHING_EXECUTION_TIMED_OUT });
      expect(target.status).toBe("FAILED");
    });
  });

  describe("tenant binding", () => {
    it("refuses a payload whose workspace is not the BackgroundJob's workspace, before touching the target", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      const otherWorkspace = t.prisma.seedWorkspace();
      const job = t.prisma.backgroundJob.insert({ workspaceId: otherWorkspace.id });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId, { backgroundJobId: job.id as string });

      expect(outcome).toMatchObject({ kind: "permanent", errorCode: "JOB_WORKSPACE_MISMATCH" });
      expect(target.status).toBe("QUEUED");
      expect(t.calls).toHaveLength(0);
    });

    it("runs normally when the BackgroundJob belongs to the same workspace", async () => {
      const t = setup();
      const target = t.prisma.seedTarget(t.workspace.id);
      const job = t.prisma.backgroundJob.insert({ workspaceId: t.workspace.id });

      const outcome = await t.service.execute(t.workspace.publicId, target.publicId, { backgroundJobId: job.id as string });

      expect(outcome.kind).toBe("success");
    });
  });
});
