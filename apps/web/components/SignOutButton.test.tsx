import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockResponse } from "../lib/test-mock-response";
import { SignOutButton } from "./SignOutButton";
import { AccountMenu } from "./shell/AccountMenu";

const mockPush = jest.fn();
const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, refresh: mockRefresh }) }));

describe("signing out — audit remediation: never stuck on “Signing out…”", () => {
  let fetchSpy: jest.Mock;
  beforeEach(() => {
    mockPush.mockClear();
    mockRefresh.mockClear();
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
  });

  it("SignOutButton: posts to the logout route and goes to /login", async () => {
    fetchSpy.mockResolvedValue(mockResponse({ data: { success: true } }));
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole("button", { name: /Sign out/ }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/login"));
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
    expect(mockRefresh).toHaveBeenCalled();
  });

  it.each([
    ["the request rejects (offline)", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the route answers with an error", () => Promise.resolve(mockResponse({ code: "X", message: "x" }, 500))],
  ])("SignOutButton: still goes to /login and is usable again when %s", async (_label, outcome) => {
    fetchSpy.mockImplementation(outcome);
    render(<SignOutButton />);
    const button = screen.getByRole("button", { name: /Sign out/ });

    await userEvent.click(button);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/login"));
    await waitFor(() => expect(button).toBeEnabled());
    // Nothing alarming is shown.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("AccountMenu: still goes to /login and leaves “Signing out…” when the request rejects", async () => {
    fetchSpy.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<AccountMenu role="Owner" />);
    await userEvent.click(screen.getByRole("button", { name: /Account/ }));

    await userEvent.click(await screen.findByRole("menuitem", { name: /Sign out/ }));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/login"));
    await waitFor(() => expect(screen.queryByText("Signing out…")).not.toBeInTheDocument());
  });
});
