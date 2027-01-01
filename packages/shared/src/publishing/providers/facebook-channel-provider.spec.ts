import { PublishingProviderPermanentError, PublishingProviderRetryableError } from "../publishing-provider-error";
import type { PublishingExecutionCallbacks, PublishingPublishInput } from "../publishing-provider.interface";
import { FacebookChannelProvider, isFacebookCheckpoint } from "./facebook-channel-provider";
import { startMetaFixtureServer, type MetaFixtureServer } from "./meta-test-fixture-server";

const CREDENTIAL = { accessToken: "fixture-page-token", pageId: "page-123" };
const VIDEO_BYTES = Buffer.alloc(20, 7);

function mediaReaderFor(bytes: Buffer): NonNullable<PublishingExecutionCallbacks["mediaReader"]> {
  return {
    headObject: async () => ({ sizeBytes: bytes.length, contentType: "video/mp4" }),
    readRange: async (_id, start, end) => bytes.subarray(start, end + 1),
  };
}

function callbacksWithCheckpoint(mediaReader: NonNullable<PublishingExecutionCallbacks["mediaReader"]>) {
  const saved: Record<string, unknown>[] = [];
  const callbacks: PublishingExecutionCallbacks = {
    saveCheckpoint: async (detail) => {
      saved.push(detail);
    },
    mediaReader,
  };
  return { callbacks, getSaved: () => saved };
}

const BASE_INPUT: PublishingPublishInput = {
  contentType: "VIDEO",
  metadata: { caption: "A great caption." },
  artifact: { mediaAssetPublicId: "asset-1" },
  operationToken: "publishing:target-1:attempt:0",
};

describe("FacebookChannelProvider", () => {
  let server: MetaFixtureServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("reports truthful capabilities — VIDEO + SOCIAL_POST (media optional), no privacy concept, caption supported", () => {
    const provider = new FacebookChannelProvider({ appId: "app-1" });
    expect(provider.getCapabilities()).toEqual({
      supportedContentTypes: ["VIDEO", "SOCIAL_POST"],
      requiresRenderedMedia: true,
      requiresTitle: false,
      requiresDescription: false,
      supportsTags: false,
      supportsCaption: true,
      socialPostMediaRequirement: "OPTIONAL",
      supportedPrivacyOptions: undefined,
    });
  });

  it("validateConnection succeeds against a real Page id lookup", async () => {
    server = await startMetaFixtureServer((req) => {
      if (req.path.startsWith(`/v25.0/${CREDENTIAL.pageId}`)) return { status: 200, json: { id: CREDENTIAL.pageId } };
      return { status: 500, json: {} };
    });
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url });
    const result = await provider.validateConnection({ channelAccountId: "acct-1", decryptedCredential: CREDENTIAL, tokenExpiresAt: null });
    expect(result).toEqual({ healthy: true });
  });

  it("validateConnection reports CREDENTIAL_REVOKED on an invalid/expired token (Graph error code 190)", async () => {
    server = await startMetaFixtureServer(() => ({ status: 401, json: { error: { message: "Invalid OAuth access token.", code: 190, type: "OAuthException" } } }));
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url });
    const result = await provider.validateConnection({ channelAccountId: "acct-1", decryptedCredential: CREDENTIAL, tokenExpiresAt: null });
    expect(result.healthy).toBe(false);
    expect(result.reasonCode).toBe("CREDENTIAL_REVOKED");
  });

  it("validateConnection reports CREDENTIAL_INVALID on a missing-permission error", async () => {
    server = await startMetaFixtureServer(() => ({ status: 403, json: { error: { message: "Missing permission.", code: 10, type: "OAuthException" } } }));
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url });
    const result = await provider.validateConnection({ channelAccountId: "acct-1", decryptedCredential: CREDENTIAL, tokenExpiresAt: null });
    expect(result.healthy).toBe(false);
    expect(result.reasonCode).toBe("CREDENTIAL_INVALID");
  });

  it("validateConnection fails safely (CREDENTIAL_INVALID) when pageId is missing from the stored credential", async () => {
    const provider = new FacebookChannelProvider({ appId: "app-1" });
    const result = await provider.validateConnection({ channelAccountId: "acct-1", decryptedCredential: { accessToken: "x" }, tokenExpiresAt: null });
    expect(result).toEqual({ healthy: false, reasonCode: "CREDENTIAL_INVALID", detail: "Stored Facebook credential is missing required fields." });
  });

  it("publishes a video through the full 3-phase resumable upload: session create, chunk transfer, page video post", async () => {
    server = await startMetaFixtureServer((req) => {
      if (req.path === `/v25.0/app-1/uploads`) return { status: 200, json: { id: "upload:sess-1" } };
      if (req.path === "/upload:sess-1") return { status: 200, json: { h: "file-handle-abc" } };
      if (req.path === `/v25.0/${CREDENTIAL.pageId}/videos`) return { status: 200, json: { id: "fb-video-1" } };
      return { status: 500, json: {} };
    });
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

    const result = await provider.publish(BASE_INPUT, CREDENTIAL, callbacks);

    expect(result).toEqual({ externalContentId: "fb-video-1" });
    const postReq = server.requests.find((r) => r.path === `/v25.0/${CREDENTIAL.pageId}/videos`)!;
    expect((postReq.body as Record<string, unknown>).description).toBe("A great caption.");
    expect((postReq.body as Record<string, unknown>).fbuploader_video_file_chunk).toBe("file-handle-abc");
  });

  it("saves an UPLOAD_SESSION checkpoint before transferring any bytes, then a PAGE_POST_ATTEMPTED checkpoint before the non-idempotent post call", async () => {
    server = await startMetaFixtureServer((req) => {
      if (req.path === `/v25.0/app-1/uploads`) return { status: 200, json: { id: "upload:sess-2" } };
      if (req.path === "/upload:sess-2") return { status: 200, json: { h: "handle" } };
      return { status: 200, json: { id: "fb-video-2" } };
    });
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks, getSaved } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

    await provider.publish(BASE_INPUT, CREDENTIAL, callbacks);

    expect(getSaved()).toEqual([
      { phase: "UPLOAD_SESSION", uploadSessionId: "sess-2" },
      { phase: "PAGE_POST_ATTEMPTED", uploadSessionId: "sess-2" },
    ]);
  });

  it("duplicate/crash reconciliation: a PAGE_POST_ATTEMPTED prior checkpoint blocks the retry permanently — NEVER calls /PAGE_ID/videos again", async () => {
    server = await startMetaFixtureServer(() => ({ status: 500, json: { error: { message: "should never be reached" } } }));
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

    await expect(
      provider.publish({ ...BASE_INPUT, priorCheckpoint: { phase: "PAGE_POST_ATTEMPTED", uploadSessionId: "sess-x" } }, CREDENTIAL, callbacks),
    ).rejects.toMatchObject({ errorCode: "FACEBOOK_PUBLISH_OUTCOME_UNKNOWN" });
    expect(server.requests).toHaveLength(0);
  });

  it("an UPLOAD_SESSION prior checkpoint (byte transfer not yet finished) safely resumes without creating a second upload session", async () => {
    server = await startMetaFixtureServer((req) => {
      if (req.path === `/v25.0/app-1/uploads`) return { status: 500, json: { error: { message: "must not be called on resume" } } };
      if (req.path === "/upload:sess-resume") return { status: 200, json: { h: "resumed-handle" } };
      return { status: 200, json: { id: "fb-video-resumed" } };
    });
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

    const result = await provider.publish({ ...BASE_INPUT, priorCheckpoint: { phase: "UPLOAD_SESSION", uploadSessionId: "sess-resume" } }, CREDENTIAL, callbacks);

    expect(result).toEqual({ externalContentId: "fb-video-resumed" });
    expect(server.requests.some((r) => r.path === `/v25.0/app-1/uploads`)).toBe(false);
  });

  it("classifies a rate-limit error (code 4) as retryable", async () => {
    server = await startMetaFixtureServer(() => ({ status: 200, json: { error: { message: "Too many calls.", code: 4, is_transient: true } } }));
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));
    await expect(provider.publish(BASE_INPUT, CREDENTIAL, callbacks)).rejects.toBeInstanceOf(PublishingProviderRetryableError);
  });

  it("classifies an invalid-token error (code 190) as permanent", async () => {
    server = await startMetaFixtureServer(() => ({ status: 401, json: { error: { message: "Invalid token.", code: 190 } } }));
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));
    await expect(provider.publish(BASE_INPUT, CREDENTIAL, callbacks)).rejects.toBeInstanceOf(PublishingProviderPermanentError);
  });

  it("never logs/persists the access token — it appears only in the Authorization header, never in a captured request body", async () => {
    server = await startMetaFixtureServer((req) => {
      if (req.path === `/v25.0/app-1/uploads`) return { status: 200, json: { id: "upload:sess-3" } };
      if (req.path === "/upload:sess-3") return { status: 200, json: { h: "handle" } };
      return { status: 200, json: { id: "fb-video-3" } };
    });
    const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));
    await provider.publish(BASE_INPUT, CREDENTIAL, callbacks);
    const serializedBodies = JSON.stringify(server.requests.map((r) => r.body));
    expect(serializedBodies).not.toContain(CREDENTIAL.accessToken);
  });

  it("rejects a non-VIDEO/SOCIAL_POST content type permanently", async () => {
    const provider = new FacebookChannelProvider({ appId: "app-1" });
    const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));
    await expect(provider.publish({ ...BASE_INPUT, contentType: "BLOG" }, CREDENTIAL, callbacks)).rejects.toMatchObject({ errorCode: "FACEBOOK_UNSUPPORTED_CONTENT_TYPE" });
  });

  describe("SOCIAL_POST (Module 10 Phase 10.5)", () => {
    const SOCIAL_INPUT: PublishingPublishInput = { contentType: "SOCIAL_POST", metadata: { caption: "Charging your EV at home is easier than you think.\n\n#ev #evcharging" }, operationToken: "publishing:target-2:attempt:0" };

    it("caption-only (no artifact) publishes a real Page feed text post, never the video-upload endpoint", async () => {
      server = await startMetaFixtureServer((req) => {
        if (req.path === `/v25.0/${CREDENTIAL.pageId}/feed`) return { status: 200, json: { id: "fb-feed-1" } };
        return { status: 500, json: { error: { message: "should never be reached" } } };
      });
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

      const result = await provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks);

      expect(result).toEqual({ externalContentId: "fb-feed-1" });
      expect(server.requests.every((r) => !r.path.includes("/videos") && !r.path.includes("/uploads"))).toBe(true);
      const feedReq = server.requests.find((r) => r.path === `/v25.0/${CREDENTIAL.pageId}/feed`)!;
      expect((feedReq.body as Record<string, unknown>).message).toBe(SOCIAL_INPUT.metadata.caption);
    });

    it("saves a SOCIAL_POST_ATTEMPTED checkpoint before the non-idempotent feed-post call", async () => {
      server = await startMetaFixtureServer(() => ({ status: 200, json: { id: "fb-feed-2" } }));
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks, getSaved } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

      await provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks);

      expect(getSaved()).toEqual([{ phase: "SOCIAL_POST_ATTEMPTED" }]);
    });

    it("a SOCIAL_POST_ATTEMPTED prior checkpoint blocks a retry permanently — never calls /feed again", async () => {
      server = await startMetaFixtureServer(() => ({ status: 500, json: { error: { message: "should never be reached" } } }));
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

      await expect(provider.publish({ ...SOCIAL_INPUT, priorCheckpoint: { phase: "SOCIAL_POST_ATTEMPTED" } }, CREDENTIAL, callbacks)).rejects.toMatchObject({ errorCode: "FACEBOOK_PUBLISH_OUTCOME_UNKNOWN" });
      expect(server.requests).toHaveLength(0);
    });

    // Audit remediation — the attempt marker may be cleared ONLY when
    // Facebook's answer proves the post was not created.
    function callbacksWithClear(mediaReader: NonNullable<PublishingExecutionCallbacks["mediaReader"]>) {
      const base = callbacksWithCheckpoint(mediaReader);
      let cleared = 0;
      base.callbacks.clearCheckpoint = async () => {
        cleared += 1;
      };
      return { ...base, getCleared: () => cleared };
    }

    it("clears the attempt marker when /feed is definitely rejected (4xx with a Graph error body), so an ordinary retry can proceed", async () => {
      server = await startMetaFixtureServer(() => ({ status: 400, json: { error: { message: "Invalid parameter", type: "OAuthException", code: 100 } } }));
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks, getSaved, getCleared } = callbacksWithClear(mediaReaderFor(VIDEO_BYTES));

      await expect(provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks)).rejects.toMatchObject({ errorCode: "META_INVALID_PAYLOAD" });
      expect(getSaved()).toEqual([{ phase: "SOCIAL_POST_ATTEMPTED" }]);
      expect(getCleared()).toBe(1);
    });

    it("clears the attempt marker on a rejected rate-limit answer (4xx, code 4) — the post was not created", async () => {
      server = await startMetaFixtureServer(() => ({ status: 400, json: { error: { message: "Too many calls", code: 4 } } }));
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks, getCleared } = callbacksWithClear(mediaReaderFor(VIDEO_BYTES));

      await expect(provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks)).rejects.toBeInstanceOf(PublishingProviderRetryableError);
      expect(getCleared()).toBe(1);
    });

    it.each([
      ["a 5xx with a Graph error body", { status: 500, json: { error: { message: "boom", code: 100 } } }],
      ["a 5xx with no body", { status: 503, json: undefined }],
      ["a 4xx with no structured Graph error (proxy page)", { status: 400, json: { message: "Bad Request" } }],
      ["a 4xx Meta flags is_transient", { status: 400, json: { error: { message: "try later", code: 100, is_transient: true } } }],
      ["Meta's catch-all unknown error (code 1)", { status: 400, json: { error: { message: "An unknown error occurred", code: 1 } } }],
      ["a 2xx whose body carries no post id", { status: 200, json: { success: true } }],
    ])("KEEPS the attempt marker when the outcome is unknown: %s", async (_label, response) => {
      server = await startMetaFixtureServer(() => response);
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks, getSaved, getCleared } = callbacksWithClear(mediaReaderFor(VIDEO_BYTES));

      await expect(provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks)).rejects.toBeDefined();
      expect(getSaved()).toEqual([{ phase: "SOCIAL_POST_ATTEMPTED" }]);
      expect(getCleared()).toBe(0);
    });

    it("KEEPS the attempt marker on a network failure (no response at all)", async () => {
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: "http://127.0.0.1:1", uploadBaseUrl: "http://127.0.0.1:1" });
      const { callbacks, getCleared } = callbacksWithClear(mediaReaderFor(VIDEO_BYTES));

      await expect(provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks)).rejects.toMatchObject({ errorCode: "META_NETWORK_ERROR" });
      expect(getCleared()).toBe(0);
    });

    it("a failing clearCheckpoint never masks the classified rejection (the marker simply stays — the conservative outcome)", async () => {
      server = await startMetaFixtureServer(() => ({ status: 400, json: { error: { message: "Invalid parameter", code: 100 } } }));
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));
      callbacks.clearCheckpoint = async () => {
        throw new Error("database unavailable");
      };

      await expect(provider.publish(SOCIAL_INPUT, CREDENTIAL, callbacks)).rejects.toMatchObject({ errorCode: "META_INVALID_PAYLOAD" });
    });

    it("VIDEO: clears PAGE_POST_ATTEMPTED when /videos is definitely rejected, keeps it on a 5xx", async () => {
      let videoResponse: { status: number; json: unknown } = { status: 400, json: { error: { message: "Invalid token.", code: 190 } } };
      server = await startMetaFixtureServer((req) => {
        if (req.path === `/v25.0/app-1/uploads`) return { status: 200, json: { id: "upload:sess-rej" } };
        if (req.path === "/upload:sess-rej") return { status: 200, json: { h: "handle-rej" } };
        return videoResponse;
      });
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });

      const rejected = callbacksWithClear(mediaReaderFor(VIDEO_BYTES));
      await expect(provider.publish(BASE_INPUT, CREDENTIAL, rejected.callbacks)).rejects.toMatchObject({ errorCode: "META_UNAUTHORIZED" });
      expect(rejected.getSaved().map((c) => c.phase)).toEqual(["UPLOAD_SESSION", "PAGE_POST_ATTEMPTED"]);
      expect(rejected.getCleared()).toBe(1);

      videoResponse = { status: 502, json: undefined };
      const unknown = callbacksWithClear(mediaReaderFor(VIDEO_BYTES));
      await expect(provider.publish(BASE_INPUT, CREDENTIAL, unknown.callbacks)).rejects.toBeInstanceOf(PublishingProviderRetryableError);
      expect(unknown.getCleared()).toBe(0);
    });

    it("a VIDEO-typed attached artifact reuses the existing resumable-upload path verbatim", async () => {
      server = await startMetaFixtureServer((req) => {
        if (req.path === `/v25.0/app-1/uploads`) return { status: 200, json: { id: "upload:sess-social" } };
        if (req.path === "/upload:sess-social") return { status: 200, json: { h: "handle-social" } };
        if (req.path === `/v25.0/${CREDENTIAL.pageId}/videos`) return { status: 200, json: { id: "fb-video-social" } };
        return { status: 500, json: {} };
      });
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const { callbacks } = callbacksWithCheckpoint(mediaReaderFor(VIDEO_BYTES));

      const result = await provider.publish({ ...SOCIAL_INPUT, artifact: { mediaAssetPublicId: "asset-video" } }, CREDENTIAL, callbacks);
      expect(result).toEqual({ externalContentId: "fb-video-social" });
    });

    it("an IMAGE-typed attached artifact fails honestly — never a silent/broken call", async () => {
      server = await startMetaFixtureServer(() => ({ status: 500, json: { error: { message: "should never be reached" } } }));
      const provider = new FacebookChannelProvider({ appId: "app-1", graphBaseUrl: server.url, uploadBaseUrl: server.url });
      const imageReader: NonNullable<PublishingExecutionCallbacks["mediaReader"]> = { headObject: async () => ({ sizeBytes: 10, contentType: "image/jpeg" }), readRange: async () => Buffer.alloc(10) };
      const { callbacks } = callbacksWithCheckpoint(imageReader);

      await expect(provider.publish({ ...SOCIAL_INPUT, artifact: { mediaAssetPublicId: "asset-image" } }, CREDENTIAL, callbacks)).rejects.toMatchObject({ errorCode: "FACEBOOK_SOCIAL_IMAGE_NOT_YET_SUPPORTED" });
      expect(server.requests).toHaveLength(0);
    });
  });

  it("isFacebookCheckpoint accepts BOTH shapes this provider saves, and nothing else", () => {
    expect(isFacebookCheckpoint({ phase: "UPLOAD_SESSION", uploadSessionId: "s" })).toBe(true);
    expect(isFacebookCheckpoint({ phase: "PAGE_POST_ATTEMPTED", uploadSessionId: "s" })).toBe(true);
    expect(isFacebookCheckpoint({ phase: "SOCIAL_POST_ATTEMPTED" })).toBe(true);
    expect(isFacebookCheckpoint({ phase: "UPLOAD_SESSION" })).toBe(false);
    expect(isFacebookCheckpoint({ containerId: "ig" })).toBe(false);
    expect(isFacebookCheckpoint(null)).toBe(false);
  });
});
