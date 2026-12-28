import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchLists: vi.fn(),
  createList: vi.fn(),
  deleteList: vi.fn(),
}));

vi.mock("@/lib/api", () => api);

import ListsPage from "./ListsPage";

const LIST = {
  id: "list-1",
  name: "Weekly digest",
  description: null,
  fromAddress: "news@postyard.test",
  archivedAt: null,
};

describe("Lists: create after a failed load", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("does not pass the new list off as the whole list", async () => {
    api.fetchLists.mockRejectedValue(new Error("offline"));
    api.createList.mockResolvedValue({ ...LIST, id: "new", name: "Brand new" });
    render(<ListsPage />, { wrapper: MemoryRouter });
    await screen.findByText("The lists could not be loaded.");

    fireEvent.click(screen.getByRole("button", { name: "New list" }));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Brand new" },
    });
    fireEvent.change(screen.getByLabelText("From address"), {
      target: { value: "news@postyard.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Still failing: the retry stays, and no list of one row.
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByText("Lists (1)")).toBeNull();

    api.fetchLists.mockResolvedValue({
      items: [{ ...LIST, id: "new", name: "Brand new" }, LIST],
      nextCursor: null,
    });
    fireEvent.click(retry);
    expect(await screen.findByText("Lists (2)")).toBeTruthy();
  });
});

describe("Lists: Show archived", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("does not leave the rows of the old choice when the new ones fail to load", async () => {
    api.fetchLists.mockResolvedValueOnce({
      items: [LIST],
      nextCursor: "1_list-1",
    });
    render(<ListsPage />, { wrapper: MemoryRouter });
    await screen.findByText("Weekly digest");
    expect(screen.getByText("Lists (1+)")).toBeTruthy();

    api.fetchLists.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByLabelText("Show archived"));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "The lists could not be loaded.",
    );
    // Left on screen, they read as the complete answer: no "+", no Load more.
    expect(screen.queryByText("Lists (1)")).toBeNull();
    expect(screen.queryByText("Weekly digest")).toBeNull();
  });
});
