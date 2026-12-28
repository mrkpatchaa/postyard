import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchOutbox: vi.fn(),
  fetchScheduledSends: vi.fn(),
  retryOutboxItem: vi.fn(),
}));

vi.mock("@/lib/api", () => api);

import OutboxPage from "./OutboxPage";

const send = (id: string) => ({
  id,
  subject: `Message ${id}`,
  toAddress: "to@postyard.test",
  fromAddress: "from@postyard.test",
  status: "failed",
  attempts: 1,
  nextRetryAt: null,
  lastError: null,
});

describe("Outbox", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.fetchScheduledSends.mockResolvedValue({ items: [] });
  });

  it("does not say that every message went out", async () => {
    api.fetchOutbox.mockResolvedValue({ items: [], nextCursor: null });
    render(<OutboxPage />);
    expect(
      await screen.findByText("No send is retrying or failed."),
    ).toBeTruthy();
    expect(screen.queryByText(/Every message went out/)).toBeNull();
  });

  it("warns above the old rows until a reload works", async () => {
    api.fetchOutbox.mockResolvedValueOnce({
      items: [send("a")],
      nextCursor: "1_a",
    });
    render(<OutboxPage />);
    await screen.findByText("Message a");

    api.retryOutboxItem.mockResolvedValue({ outcome: "failed" });
    api.fetchOutbox.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    await screen.findByText(/The outbox could not be loaded/);
    expect(await screen.findByText("Message a")).toBeTruthy();

    // Another page is not a reload: the rows above it are still old.
    api.fetchOutbox.mockResolvedValueOnce({
      items: [send("b")],
      nextCursor: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Message b");
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("could not be loaded again");

    api.fetchOutbox.mockResolvedValueOnce({
      items: [send("a")],
      nextCursor: null,
    });
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await screen.findByText("Message a")).toBeTruthy();
  });
});
