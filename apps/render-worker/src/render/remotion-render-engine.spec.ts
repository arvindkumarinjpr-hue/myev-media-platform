import { promises as fs } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { VideoRenderInputV1 } from "@myev/shared";
import { RemotionRenderEngine } from "./remotion-render-engine";

/**
 * Audit remediation — the engine must stop a render when its context's
 * AbortSignal fires. Remotion itself is mocked (no Chromium here): what
 * is under test is that the abort reaches Remotion's own cancel signal
 * and that an aborted render is never reported as a finished one.
 */
const cancelCallbacks: Array<() => void> = [];
const renderMedia = jest.fn();
const bundle = jest.fn(async () => "http://localhost/bundle");

jest.mock("@remotion/bundler", () => ({ bundle: (...args: unknown[]) => bundle(...(args as [])) }));
jest.mock(
  "@remotion/renderer",
  () => ({
    ensureBrowser: jest.fn(async () => undefined),
    selectComposition: jest.fn(async () => ({ id: "MyevVideo" })),
    makeCancelSignal: () => ({
      cancelSignal: (callback: () => void) => cancelCallbacks.push(callback),
      cancel: () => cancelCallbacks.forEach((callback) => callback()),
    }),
    renderMedia: (options: unknown) => renderMedia(options),
  }),

);

const input = { exportProfileId: "YOUTUBE_LONG", width: 1920, height: 1080, expectedDurationMs: 1000, branding: { layerConfigured: false, logoObjectKey: null, introRequired: false, outroRequired: false } } as unknown as VideoRenderInputV1;

describe("RemotionRenderEngine abort handling (audit remediation)", () => {
  let workDir: string;
  let entry: string;
  let engine: RemotionRenderEngine;

  beforeEach(async () => {
    cancelCallbacks.length = 0;
    renderMedia.mockReset();
    bundle.mockClear();
    workDir = await fs.mkdtemp(join(tmpdir(), "remotion-engine-spec-"));
    entry = join(workDir, "index.tsx");
    await fs.writeFile(entry, "");
    engine = new RemotionRenderEngine({ get: () => ({ engineVersion: "test", chromiumExecutablePath: "", remotionEntry: entry }) } as never);
  });
  afterEach(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  it("cancels the Remotion render when the signal aborts mid-render, and rejects", async () => {
    const controller = new AbortController();
    renderMedia.mockImplementation(
      (options: { cancelSignal: (callback: () => void) => void }) =>
        new Promise((_resolve, reject) => {
          // What Remotion does: reject once its cancel signal fires.
          options.cancelSignal(() => reject(new Error("renderMedia() got cancelled")));
          setImmediate(() => controller.abort());
        }),
    );

    await expect(engine.render(input, { workDir, assets: [], signal: controller.signal })).rejects.toThrow("cancelled");
    expect(renderMedia).toHaveBeenCalledTimes(1);
  });

  it("does not start bundling or rendering when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(engine.render(input, { workDir, assets: [], signal: controller.signal })).rejects.toThrow("render aborted");
    expect(bundle).not.toHaveBeenCalled();
    expect(renderMedia).not.toHaveBeenCalled();
  });

  it("never reports a render as finished if the abort landed while it was completing", async () => {
    const controller = new AbortController();
    renderMedia.mockImplementation(async () => {
      await fs.writeFile(join(workDir, "out.mp4"), "bytes");
      controller.abort();
    });

    await expect(engine.render(input, { workDir, assets: [], signal: controller.signal })).rejects.toThrow("render aborted");
  });

  it("renders normally with a signal that never aborts", async () => {
    renderMedia.mockImplementation(async () => {
      await fs.writeFile(join(workDir, "out.mp4"), "bytes");
    });

    const result = await engine.render(input, { workDir, assets: [], signal: new AbortController().signal });
    expect(result.videoBytes.toString()).toBe("bytes");
  });
});
