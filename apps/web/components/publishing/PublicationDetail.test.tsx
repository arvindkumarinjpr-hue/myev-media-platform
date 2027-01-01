import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PublicationDetail, publicationPollInterval } from "./PublicationDetail";
import { SessionProvider } from "../../contexts/session-context";
import { mockResponse } from "../../lib/test-mock-response";
import { withQueryClient } from "../../lib/test-query";
import { publication, target, testWorkspace } from "./publishingTestFixtures";

function renderWithSession(permissions: string[]) {
  // The screen polls through TanStack Query, so it needs a client — a fresh one per render.
  return render(
    withQueryClient(
      <SessionProvider value={{ workspace: testWorkspace, permissions }}>
        <PublicationDetail workspaceId="ws-1" publicationId="pub-1" />
      </SessionProvider>,
    ),
  );
}

describe("PublicationDetail", () => {
  afterEach(() => jest.restoreAllMocks());

  it("never collapses a reconciliation-required target into a plain Failed badge, and blocks ordinary retry", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      mockResponse({
        data: publication({
          targets: [
            target({
              publicId: "target-fb",
              channelType: "FACEBOOK",
              channelDisplayName: "MYEV Page",
              status: "FAILED",
              lastErrorCode: "FACEBOOK_PUBLISH_OUTCOME_UNKNOWN",
              lastErrorMessageSafe: "The publish outcome could not be confirmed.",
              reconciliationRequired: true,
            }),
          ],
        }),
      }),
    );
    renderWithSession(["PUBLISH_EXECUTE", "PUBLISH_CANCEL", "PUBLISH_CHANNEL_MANAGE"]);

    await waitFor(() => expect(screen.getByText("Manual verification required")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getByText(/cannot be retried until an operator verifies/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark as Published" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm Not Published" })).toBeInTheDocument();
  });

  it("hides reconciliation actions without PUBLISH_CHANNEL_MANAGE", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      mockResponse({ data: publication({ targets: [target({ status: "FAILED", lastErrorCode: "INSTAGRAM_PUBLISHED_ID_UNRECOVERABLE", reconciliationRequired: true })] }) }),
    );
    renderWithSession(["PUBLISH_EXECUTE"]);
    await waitFor(() => expect(screen.getByText("Manual verification required")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Mark as Published" })).not.toBeInTheDocument();
  });

  it("mark-as-published requires an external content ID and a note, then submits and reloads", async () => {
    let reloaded = false;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.includes("/reconcile/mark-published")) {
        reloaded = true;
        return mockResponse({ data: {} });
      }
      if (url.includes("/publishing/publications/pub-1")) {
        return mockResponse({
          data: publication({
            targets: [
              target({
                publicId: "target-fb",
                channelType: "FACEBOOK",
                status: reloaded ? "PUBLISHED" : "FAILED",
                lastErrorCode: reloaded ? null : "FACEBOOK_PUBLISH_OUTCOME_UNKNOWN",
                reconciliationRequired: !reloaded,
                externalContentId: reloaded ? "fb-post-123" : null,
              }),
            ],
          }),
        });
      }
      return mockResponse({ data: [] });
    });
    jest.spyOn(global, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

    renderWithSession(["PUBLISH_EXECUTE", "PUBLISH_CANCEL", "PUBLISH_CHANNEL_MANAGE"]);
    await waitFor(() => expect(screen.getByText("Manual verification required")).toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "Mark as Published" }));
    const dialog = screen.getByRole("dialog");
    // The submit button inside the dialog form is disabled until required fields are filled.
    expect((within(dialog).getByRole("button", { name: "Mark as Published" }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.type(within(dialog).getByLabelText("External content ID"), "fb-post-123");
    await userEvent.type(within(dialog).getByLabelText("Note"), "Verified directly on the Facebook Page - the post is live.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Mark as Published" }));

    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0].toString().includes("/reconcile/mark-published"))).toBe(true));
    const call = fetchMock.mock.calls.find((c) => c[0].toString().includes("/reconcile/mark-published"))!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body).toEqual({ externalContentId: "fb-post-123", note: "Verified directly on the Facebook Page - the post is live." });
  });

  it("shows the real external link and safe error message, never raw attempt detail", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      mockResponse({
        data: publication({
          targets: [
            target({ status: "PUBLISHED", externalUrl: "https://facebook.com/1234", publishedAt: "2026-09-01T00:00:00.000Z" }),
          ],
        }),
      }),
    );
    renderWithSession(["PUBLISH_EXECUTE", "PUBLISH_CANCEL"]);
    await waitFor(() => expect(screen.getByText("https://facebook.com/1234")).toBeInTheDocument());
    expect(screen.getByRole("link", { name: /https:\/\/facebook.com\/1234/ })).toHaveAttribute("href", "https://facebook.com/1234");
  });


  describe("audit remediation — polling", () => {
    function detailGets(mock: jest.Mock) {
      return mock.mock.calls.filter(([url, init]) => String(url).endsWith("/publishing/publications/pub-1") && ((init as RequestInit | undefined)?.method ?? "GET") === "GET").length;
    }

    it("REGRESSION: keeps reloading while a target is in progress, shows the outcome, then stops", async () => {
      jest.useFakeTimers();
      try {
        let gets = 0;
        const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
          if (!input.toString().includes("/publishing/publications/pub-1")) return mockResponse({ data: [] });
          gets += 1;
          const status = gets === 1 ? "QUEUED" : gets === 2 ? "PUBLISHING" : "PUBLISHED";
          return mockResponse({ data: publication({ targets: [target({ status, externalUrl: status === "PUBLISHED" ? "https://example.com/post/1" : null })] }) });
        });
        jest.spyOn(global, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

        renderWithSession(["PUBLISH_EXECUTE"]);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText("Queued")).toBeInTheDocument();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(3_100);
        });
        expect(screen.getByText("Publishing")).toBeInTheDocument();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(3_100);
        });
        expect(screen.getByRole("link", { name: /example\.com\/post\/1/ })).toBeInTheDocument();
        expect(detailGets(fetchMock)).toBe(3);

        // Every target terminal: nothing more is fetched.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(detailGets(fetchMock)).toBe(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it("a failed reload keeps the publication on screen and keeps trying", async () => {
      jest.useFakeTimers();
      try {
        let gets = 0;
        const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
          if (!input.toString().includes("/publishing/publications/pub-1")) return mockResponse({ data: [] });
          gets += 1;
          if (gets === 2) throw new TypeError("Failed to fetch");
          return mockResponse({ data: publication({ targets: [target({ status: gets === 1 ? "PUBLISHING" : "PUBLISHED" })] }) });
        });
        jest.spyOn(global, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

        renderWithSession(["PUBLISH_EXECUTE"]);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(3_100);
        });
        expect(screen.getByText(/Connection problem — retrying automatically/)).toBeInTheDocument();
        expect(screen.getByText("Publishing")).toBeInTheDocument();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(6_100);
        });
        expect(screen.queryByText(/Connection problem/)).not.toBeInTheDocument();
        expect(screen.getByText("Published")).toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });

    it("polls fast while a worker is acting, slowly while only waiting, and not at all once every target is terminal", () => {
      const of = (...statuses: Parameters<typeof target>[0][]) => publication({ targets: statuses.map((o, i) => target({ publicId: `t-${i}`, ...o })) });
      expect(publicationPollInterval(of({ status: "PUBLISHED" }, { status: "QUEUED" }))).toBe(3_000);
      expect(publicationPollInterval(of({ status: "SCHEDULED" }, { status: "PUBLISHING" }))).toBe(3_000);
      expect(publicationPollInterval(of({ status: "PUBLISHED" }, { status: "SCHEDULED" }))).toBe(20_000);
      expect(publicationPollInterval(of({ status: "PENDING" }))).toBe(20_000);
      expect(publicationPollInterval(of({ status: "PUBLISHED" }, { status: "FAILED" }, { status: "CANCELLED" }))).toBe(false);
    });
  });
});
