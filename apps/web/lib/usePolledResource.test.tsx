import { act, render, screen } from "@testing-library/react";
import { ApiError } from "./errors";
import { withQueryClient } from "./test-query";
import { isTransientError, usePolledResource } from "./usePolledResource";

interface Job {
  status: "RUNNING" | "DONE";
  rev: number;
}

type Loader = jest.Mock<Promise<Job>, []>;

let apply: ((next: Job) => void) | null = null;
let refetchNow: (() => void) | null = null;

function Probe({ load }: { load: Loader }) {
  const { data, error, retrying, refetch, applyResult } = usePolledResource<Job>({
    queryKey: ["job", "j1"],
    load,
    pollInterval: (job) => (job.status === "RUNNING" ? 1_000 : false),
  });
  apply = applyResult;
  refetchNow = refetch;
  return (
    <div>
      <span data-testid="state">{data ? `${data.status}#${data.rev}` : "none"}</span>
      <span data-testid="error">{error ?? ""}</span>
      <span data-testid="retrying">{String(retrying)}</span>
    </div>
  );
}

/** Lets pending promises and React updates settle, then moves the clock on. */
async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

const state = () => screen.getByTestId("state").textContent;
const retrying = () => screen.getByTestId("retrying").textContent;

function setVisibility(value: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("usePolledResource", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    setVisibility("visible");
    jest.useRealTimers();
  });

  it("polls while the resource is still changing and stops once it is settled", async () => {
    const load: Loader = jest.fn();
    load.mockResolvedValueOnce({ status: "RUNNING", rev: 1 }).mockResolvedValueOnce({ status: "RUNNING", rev: 2 }).mockResolvedValue({ status: "DONE", rev: 3 });
    render(withQueryClient(<Probe load={load} />));

    await advance(0);
    expect(state()).toBe("RUNNING#1");
    await advance(1_000);
    expect(state()).toBe("RUNNING#2");
    await advance(1_000);
    expect(state()).toBe("DONE#3");
    expect(load).toHaveBeenCalledTimes(3);

    await advance(60_000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("never polls a resource that loads already settled", async () => {
    const load: Loader = jest.fn().mockResolvedValue({ status: "DONE", rev: 1 });
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    await advance(60_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("REGRESSION: a failed poll does not end polling — it backs off, reports `retrying`, keeps the last state, and recovers", async () => {
    const load: Loader = jest.fn();
    load
      .mockResolvedValueOnce({ status: "RUNNING", rev: 1 })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new ApiError(503, { code: "X", message: "Service unavailable" }))
      .mockResolvedValue({ status: "DONE", rev: 2 });
    render(withQueryClient(<Probe load={load} />));

    await advance(0);
    expect(state()).toBe("RUNNING#1");

    await advance(1_000); // poll #2 fails
    expect(load).toHaveBeenCalledTimes(2);
    expect(retrying()).toBe("true");
    expect(state()).toBe("RUNNING#1"); // nothing thrown away
    expect(screen.getByTestId("error").textContent).not.toBe("");

    // Backoff: after one failure the next attempt is 2s away, not 1s.
    await advance(1_500);
    expect(load).toHaveBeenCalledTimes(2);
    await advance(600); // poll #3 fails
    expect(load).toHaveBeenCalledTimes(3);
    expect(retrying()).toBe("true");

    // After two failures: 4s.
    await advance(3_500);
    expect(load).toHaveBeenCalledTimes(3);
    await advance(600); // poll #4 succeeds
    expect(load).toHaveBeenCalledTimes(4);
    expect(state()).toBe("DONE#2");
    expect(retrying()).toBe("false");
    expect(screen.getByTestId("error").textContent).toBe("");
  });

  it("caps the backoff at 30s", async () => {
    const load: Loader = jest.fn();
    load.mockResolvedValueOnce({ status: "RUNNING", rev: 1 }).mockRejectedValue(new TypeError("Failed to fetch"));
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    await advance(10 * 60_000);
    const callsAfterTenMinutes = load.mock.calls.length;
    await advance(5 * 60_000);
    // Still trying, roughly every 30s — not stopped, not hammering.
    const extra = load.mock.calls.length - callsAfterTenMinutes;
    expect(extra).toBeGreaterThanOrEqual(9);
    expect(extra).toBeLessThanOrEqual(11);
  });

  it("keeps retrying an initial load that fails transiently, then shows the data", async () => {
    const load: Loader = jest.fn();
    load.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ status: "DONE", rev: 1 });
    render(withQueryClient(<Probe load={load} />));

    await advance(0);
    expect(state()).toBe("none");
    expect(retrying()).toBe("true");

    await advance(4_100);
    expect(state()).toBe("DONE#1");
    expect(retrying()).toBe("false");
  });

  it.each([403, 404])("does not retry a %i — asking again will not change the answer", async (status) => {
    const load: Loader = jest.fn().mockRejectedValue(new ApiError(status, { code: "X", message: "No." }));
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    await advance(120_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(retrying()).toBe("false");
    expect(screen.getByTestId("error").textContent).toBe("No.");
  });

  it("refetch() tries again on demand after a permanent failure", async () => {
    const load: Loader = jest.fn();
    load.mockRejectedValueOnce(new ApiError(404, { code: "X", message: "No." })).mockResolvedValue({ status: "DONE", rev: 1 });
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    act(() => refetchNow!());
    await advance(0);
    expect(state()).toBe("DONE#1");
    expect(screen.getByTestId("error").textContent).toBe("");
  });

  it("REGRESSION: a poll already in flight cannot overwrite the newer state a mutation returned", async () => {
    let resolveStalePoll: (job: Job) => void = () => undefined;
    const load: Loader = jest.fn();
    load
      .mockResolvedValueOnce({ status: "RUNNING", rev: 1 })
      .mockImplementationOnce(() => new Promise<Job>((resolve) => (resolveStalePoll = resolve)))
      .mockResolvedValue({ status: "DONE", rev: 9 });
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    await advance(1_000); // poll #2 is now in flight, holding the old state
    expect(load).toHaveBeenCalledTimes(2);

    // The user's action completes and returns the new read model…
    act(() => apply!({ status: "DONE", rev: 5 }));
    await advance(0);
    expect(state()).toBe("DONE#5");

    // …and only then does the stale poll answer.
    await act(async () => {
      resolveStalePoll({ status: "RUNNING", rev: 1 });
      await Promise.resolve();
    });
    await advance(0);
    expect(state()).toBe("DONE#5");

    // The adopted state is settled, so polling has stopped too.
    await advance(60_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("applyResult with a still-changing state resumes polling", async () => {
    const load: Loader = jest.fn();
    load.mockResolvedValueOnce({ status: "DONE", rev: 1 }).mockResolvedValue({ status: "DONE", rev: 3 });
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    await advance(10_000);
    expect(load).toHaveBeenCalledTimes(1);

    act(() => apply!({ status: "RUNNING", rev: 2 }));
    await advance(0);
    expect(state()).toBe("RUNNING#2");
    await advance(1_000);
    expect(state()).toBe("DONE#3");
  });

  it("does not poll while the tab is hidden, and catches up as soon as it is visible again", async () => {
    const load: Loader = jest.fn().mockImplementation(async () => ({ status: "RUNNING", rev: load.mock.calls.length }));
    render(withQueryClient(<Probe load={load} />));
    await advance(0);
    await advance(1_000);
    expect(load).toHaveBeenCalledTimes(2);

    setVisibility("hidden");
    await advance(30_000);
    expect(load).toHaveBeenCalledTimes(2);

    setVisibility("visible");
    await advance(0);
    expect(load).toHaveBeenCalledTimes(3);
    await advance(1_000);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("stops polling on unmount", async () => {
    const load: Loader = jest.fn().mockResolvedValue({ status: "RUNNING", rev: 1 });
    const { unmount } = render(withQueryClient(<Probe load={load} />));
    await advance(0);
    unmount();
    await advance(30_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("isTransientError: network errors, 5xx, 408 and 429 are; other API errors are not", () => {
    expect(isTransientError(new TypeError("Failed to fetch"))).toBe(true);
    for (const status of [500, 502, 503, 504, 408, 429]) expect(isTransientError(new ApiError(status, { code: "X", message: "x" }))).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 422]) expect(isTransientError(new ApiError(status, { code: "X", message: "x" }))).toBe(false);
  });
});
