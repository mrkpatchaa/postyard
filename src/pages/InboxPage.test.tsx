import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import type { GroupedConversation, GroupedItem } from "@/lib/api";

const api = vi.hoisted(() => ({
  fetchGroupedPeople: vi.fn(),
  fetchStats: vi.fn(),
  updateMailState: vi.fn(),
  // What an open conversation asks for.
  fetchCustomerByPerson: vi.fn(() => Promise.resolve({ customer: null })),
  fetchPersonEmails: vi.fn(() =>
    Promise.resolve({ emails: [], inboxes: [], nextCursor: null }),
  ),
  fetchPersonEnrollment: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/hooks/useRealtimeUpdates", () => ({ useRealtimeUpdates: vi.fn() }));

import InboxPage from "@/pages/InboxPage";

function person(id: string, name: string): GroupedItem {
  return {
    type: "person",
    id,
    email: `${id}@example.test`,
    name,
    lastEmailAt: 1_800_000_000,
    recipients: ["support@example.test"],
    recipientCount: 1,
    unreadCount: 0,
    totalCount: 1,
    hasAttachment: 0,
    linkedCount: 0,
    starred: false,
    pinned: false,
    archivedAt: null,
    snoozedUntil: null,
    trashedAt: null,
    hasSent: false,
    hasReceived: true,
    latestSubject: `Hello from ${name}`,
    snippet: null,
    category: "primary",
  };
}

function group(id: string, ...names: string[]): GroupedConversation {
  return {
    type: "group",
    id,
    inbox: "support@example.test",
    participants: names.map((name) => ({
      id: name,
      name,
      email: `${name}@example.test`,
    })),
    ccParticipants: [],
    lastEmailAt: 1_800_000_000,
    unreadCount: 0,
    totalCount: 2,
    hasAttachment: 0,
    starred: false,
    pinned: false,
    archivedAt: null,
    snoozedUntil: null,
    trashedAt: null,
    hasSent: false,
    hasReceived: true,
    latestSubject: "A shared question",
    snippet: null,
    category: "primary",
  };
}

function page(...data: GroupedItem[]) {
  return {
    data,
    total: data.length,
    page: 1,
    limit: 40,
    aggregates: {
      unreadRowCount: 0,
      attachmentRowCount: 0,
      multiInboxRowCount: 0,
      totalUnreadEmails: 0,
    },
  };
}

function renderInbox() {
  return render(
    <MemoryRouter>
      <InboxPage />
    </MemoryRouter>,
  );
}

describe("InboxPage list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Whatever else the page asks for has no answer here.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 503 })),
    );
    // jsdom has none: a wide screen.
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    api.fetchStats.mockResolvedValue({
      senderIdentities: [],
      recipients: ["support@example.test"],
    });
    api.updateMailState.mockResolvedValue({ data: [], undo: [] });
  });

  it("says that the list could not be loaded, and loads it on Try again", async () => {
    api.fetchGroupedPeople
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(page(person("ann", "Ann")));
    renderInbox();

    expect(
      await screen.findByText("Couldn't load your conversations."),
    ).toBeTruthy();
    expect(screen.queryByText(/You're all caught up/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Ann")).toBeTruthy();
    expect(screen.queryByText("Couldn't load your conversations.")).toBeNull();
  });

  it.each(["List", "Table"])(
    "has a checkbox and a button that opens for people and groups in %s view",
    async (view) => {
      api.fetchGroupedPeople.mockResolvedValue(
        page(person("ann", "Ann"), group("c1", "Cleo", "Dan")),
      );
      renderInbox();
      await screen.findByText("Ann");
      fireEvent.click(screen.getByRole("button", { name: view }));

      for (const name of ["Ann", "Cleo, Dan"]) {
        const box = await screen.findByRole("checkbox", {
          name: `Select ${name}`,
        });
        const open = screen.getAllByRole("button", {
          name: new RegExp(name),
        })[0]!;
        expect(open.contains(box) || box.contains(open)).toBe(false);
        fireEvent.click(box);
      }
      // Both stay checked: one selection.
      for (const name of ["Ann", "Cleo, Dan"])
        screen.getByRole("checkbox", { name: `Select ${name}`, checked: true });
    },
  );

  it.each([
    [
      "page",
      () => fireEvent.click(screen.getByRole("button", { name: /next/i })),
    ],
    [
      "search",
      () =>
        fireEvent.change(screen.getByPlaceholderText(/search/i), {
          target: { value: "a" },
        }),
    ],
  ])("a change of %s ends the selection", async (_, change) => {
    api.fetchGroupedPeople.mockResolvedValue({
      ...page(person("ann", "Ann")),
      total: 90,
    });
    renderInbox();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select Ann" }),
    );
    change();
    await waitFor(() =>
      expect(api.fetchGroupedPeople).toHaveBeenCalledTimes(2),
    );
    await screen.findByRole("checkbox", { name: "Select Ann", checked: false });
  });

  it("archives one conversation on a double click, not the next one too", async () => {
    api.fetchGroupedPeople.mockResolvedValue(
      page(person("ann", "Ann"), person("bob", "Bob")),
    );
    renderInbox();
    await screen.findByText("Ann");
    const firstArchive = () =>
      screen.getAllByRole("button", { name: "Archive" })[0];

    // A mouse click has a `detail` of 1 or more; a key press has 0.
    const start = performance.now();
    fireEvent.click(firstArchive(), { detail: 1 });
    await waitFor(() => expect(screen.queryByText("Ann")).toBeNull());
    // Bob's row is now where Ann's was.
    fireEvent.click(firstArchive(), { detail: 2 });
    expect(performance.now() - start).toBeLessThan(500);

    expect(api.updateMailState.mock.calls.map(([items]) => items)).toEqual([
      [{ type: "person", id: "ann" }],
    ]);
    expect(screen.getByText("Bob")).toBeTruthy();
  });

  it.each([
    ["Star", "Unstar"],
    ["Pin to top", "Unpin"],
  ])(
    "takes a %s that was not saved off the open conversation",
    async (name, undo) => {
      let fail = (_: Error) => {};
      api.fetchGroupedPeople.mockResolvedValue(page(person("ann", "Ann")));
      api.updateMailState.mockReturnValue(
        new Promise((_, reject) => (fail = reject)),
      );
      renderInbox();
      fireEvent.click(await screen.findByText("Ann"));
      const pane = within(document.getElementById("pt-reading")!);
      fireEvent.click(await pane.findByRole("button", { name }));
      expect(await pane.findByRole("button", { name: undo })).toBeTruthy();
      fail(new Error("offline"));
      expect(await pane.findByRole("button", { name })).toBeTruthy();
    },
  );

  it("leaves a saved change alone when another one fails", async () => {
    let fail = (_: Error) => {};
    api.fetchGroupedPeople
      .mockResolvedValueOnce(page(person("ann", "Ann")))
      .mockRejectedValue(new Error("offline"));
    api.updateMailState.mockReturnValueOnce(
      new Promise((_, reject) => (fail = reject)),
    );
    renderInbox();
    fireEvent.click(await screen.findByText("Ann"));
    const pane = within(document.getElementById("pt-reading")!);
    fireEvent.click(await pane.findByRole("button", { name: "Star" }));
    fireEvent.click(await pane.findByRole("button", { name: "Pin to top" }));
    await pane.findByRole("button", { name: "Unpin" });
    fail(new Error("offline"));
    expect(await pane.findByRole("button", { name: "Star" })).toBeTruthy();
    expect(pane.getByRole("button", { name: "Unpin" })).toBeTruthy();
  });
});
