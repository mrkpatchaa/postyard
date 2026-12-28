import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchBlocklist: vi.fn(),
  fetchOutbox: vi.fn(),
  fetchScheduledSends: vi.fn(),
}));

vi.mock("@/lib/api", () => api);

import BlocklistPage from "./BlocklistPage";
import OutboxPage from "./OutboxPage";

const rule = (id: string) => ({
  id,
  type: "domain",
  value: `row-${id}.test`,
  createdBy: null,
  createdAt: 1,
});
const send = (id: string) => ({
  id,
  subject: `row-${id}.test`,
  toAddress: "to@postyard.test",
  fromAddress: "from@postyard.test",
  status: "failed",
  attempts: 1,
  nextRetryAt: null,
  lastError: null,
});

describe.each([
  {
    name: "Blocklist",
    Page: BlocklistPage,
    load: api.fetchBlocklist,
    row: rule,
  },
  { name: "Outbox", Page: OutboxPage, load: api.fetchOutbox, row: send },
])("$name: Load more", ({ Page, load, row }) => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.fetchScheduledSends.mockResolvedValue({ items: [] });
  });

  it("shows each row once after a double click", async () => {
    let answer!: (page: unknown) => void;
    load.mockResolvedValueOnce({
      items: [row("a"), row("b")],
      nextCursor: "1_b",
    });
    load.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<Page />, { wrapper: MemoryRouter });

    const button = await screen.findByRole("button", { name: "Load more" });
    fireEvent.click(button);
    fireEvent.click(button);
    // "b" again: a row that was already put on the page.
    answer({ items: [row("b"), row("c")], nextCursor: null });

    await screen.findAllByText("row-c.test");
    expect(screen.getAllByText(/^row-/).map((el) => el.textContent)).toEqual([
      "row-a.test",
      "row-b.test",
      "row-c.test",
    ]);
    // The first page, and one request for the second.
    expect(load).toHaveBeenCalledTimes(2);
  });
});
