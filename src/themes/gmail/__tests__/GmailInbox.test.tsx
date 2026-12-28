import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fetchGroupedIds,
  fetchGroupedPeople,
  markConversationsRead,
  markEmailsRead,
  markItemsUnread,
  markPeopleRead,
  undoMailState,
  updateMailState,
} from "@/lib/api";
import { showToast } from "@/lib/toast";
import { dropOn } from "@/themes/gmail/dnd";
import GmailInbox from "@/themes/gmail/GmailInbox";

/** What the read actions and "Select all" of the Gmail list are made to. */
vi.mock("@/lib/api", async (original) => ({
  ...(await original<object>()),
  fetchGroupedIds: vi.fn(),
  fetchGroupedPeople: vi.fn(),
  fetchDraftList: vi.fn(async () => ({ drafts: [] })),
  fetchStats: vi.fn(async () => ({
    recipients: ["support@acme.dev", "sales@acme.dev"],
    senderIdentities: [],
  })),
  markConversationsRead: vi.fn(),
  markEmailsRead: vi.fn(async () => {}),
  markItemsUnread: vi.fn(),
  markPeopleRead: vi.fn(),
  undoMailState: vi.fn(async () => {}),
  updateMailState: vi.fn(async () => ({ data: [], undo: [] })),
}));
vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({ accountKnown: true, setPreferences }),
  useLayoutSettings: (_: string, defaults: object) => [defaults, () => {}],
}));
const { setPreferences } = vi.hoisted(() => ({
  setPreferences: async () => {},
}));
vi.mock("@/hooks/useRealtimeUpdates", () => ({
  useRealtimeUpdates: () => {},
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));

const person = (id: string, unreadCount: number) => ({
  type: "person",
  id,
  name: `Person ${id}`,
  email: `${id}@example.com`,
  lastEmailAt: 1_790_000_000,
  unreadCount,
  totalCount: 3,
  recipientCount: 1,
  recipients: ["support@acme.dev"],
  linkedCount: 0,
  hasAttachment: 0,
  latestSubject: "Invoice",
  hasReceived: true,
  starred: false,
  pinned: false,
  archivedAt: null,
  snoozedUntil: null,
  trashedAt: null,
});
const group = (id: string, unreadCount: number) => ({
  ...person(id, unreadCount),
  type: "group",
  inbox: "support@acme.dev",
  participants: [{ id: "x", email: "x@example.com", name: `Group ${id}` }],
  ccParticipants: [],
});

function open(path = "/") {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<Outlet context={{ onCompose: () => {} }} />}>
          <Route path="/" element={<GmailInbox />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}
const list = (rows: object[], total = rows.length) =>
  vi
    .mocked(fetchGroupedPeople)
    .mockResolvedValue({ data: rows, total } as never);
const press = (key: string, shiftKey = false) =>
  fireEvent.keyDown(document.body, { key, shiftKey });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("Undo of read marks unread what the change marked read, and nothing else", async () => {
  list([person("p1", 2)]);
  vi.mocked(markPeopleRead).mockResolvedValue({
    success: true,
    affected: 2,
    emailIds: ["em_1", "em_2"],
  });
  open();
  fireEvent.click(await screen.findByRole("checkbox", { name: /Person p1/ }));
  press("I", true);
  await waitFor(() => expect(markPeopleRead).toHaveBeenCalledTimes(1));
  press("z");
  await waitFor(() =>
    expect(markEmailsRead).toHaveBeenCalledWith(["em_1", "em_2"], false),
  );
});

it("Undo of read is for the rows that were marked, also when others failed", async () => {
  list([person("p1", 2), group("g1", 1)]);
  vi.mocked(markPeopleRead).mockResolvedValue({
    success: true,
    affected: 2,
    emailIds: ["em_1"],
  });
  vi.mocked(markConversationsRead).mockRejectedValue(new Error("offline"));
  open();
  fireEvent.click(await screen.findByRole("checkbox", { name: /Person p1/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Group/ }));
  vi.mocked(fetchGroupedPeople).mockClear();
  press("I", true);
  await act(async () => {});
  expect(showToast).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "error", message: "offline" }),
  );
  expect(fetchGroupedPeople).toHaveBeenCalled();
  press("z");
  await waitFor(() =>
    expect(markEmailsRead).toHaveBeenCalledWith(["em_1"], false),
  );
});

it("unread is for the inbox and the folder of the list, and Undo for what it changed", async () => {
  list([person("p1", 0), group("g1", 0)]);
  vi.mocked(markItemsUnread).mockResolvedValue({
    items: [
      { type: "person", id: "p1" },
      { type: "group", id: "g1" },
    ],
    // Somebody else read the message of the group: it was unread here.
    emailIds: ["em_1"],
  });
  open("/?label=support@acme.dev");
  fireEvent.click(await screen.findByRole("checkbox", { name: /Person p1/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Group/ }));
  press("U", true);
  await waitFor(() =>
    expect(markItemsUnread).toHaveBeenCalledWith(
      [
        { type: "person", id: "p1" },
        { type: "group", id: "g1" },
      ],
      { folder: "all", recipient: "support@acme.dev" },
    ),
  );
  // The list shows the change, and with it the Undo.
  await act(async () => {});
  press("z");
  await waitFor(() =>
    expect(markEmailsRead).toHaveBeenCalledWith(["em_1"], true),
  );
});

it("the Undo button of unread is for that, also after another action", async () => {
  list([person("p1", 0)]);
  vi.mocked(markItemsUnread).mockResolvedValue({
    items: [{ type: "person", id: "p1" }],
    emailIds: ["em_1"],
  });
  open();
  fireEvent.click(await screen.findByRole("checkbox", { name: /Person p1/ }));
  press("U", true);
  await act(async () => {});
  const { action } = vi.mocked(showToast).mock.lastCall![0];
  press("s");
  await waitFor(() => expect(updateMailState).toHaveBeenCalledTimes(1));
  await act(async () => action!.onClick(() => {}));
  expect(markEmailsRead).toHaveBeenCalledWith(["em_1"], true);
  expect(undoMailState).not.toHaveBeenCalled();
});

it("says so when no conversation has a message to mark unread", async () => {
  list([person("p1", 0)]);
  vi.mocked(markItemsUnread).mockResolvedValue({ items: [], emailIds: [] });
  open();
  fireEvent.click(await screen.findByRole("checkbox", { name: /Person p1/ }));
  press("U", true);
  await waitFor(() =>
    expect(showToast).toHaveBeenCalledWith({
      kind: "info",
      message: "Nothing to mark as unread",
    }),
  );
});

it("Select all that is answered after a drop selects nothing", async () => {
  list([person("p1", 0), person("p2", 0)], 60);
  let answer = (_: never) => {};
  vi.mocked(fetchGroupedIds).mockReturnValue(
    new Promise((resolve) => (answer = resolve)),
  );
  open();
  const first = await screen.findByRole("checkbox", { name: /Person p1/ });
  fireEvent.click(first);
  fireEvent.click(screen.getByRole("checkbox", { name: /Person p2/ }));
  fireEvent.click(screen.getByRole("button", { name: /Select all 60/ }));
  fireEvent.dragStart(first.closest("[draggable=true]")!, {
    dataTransfer: { setData: () => {}, setDragImage: () => {} },
  });
  act(() => dropOn("starred"));
  await act(async () =>
    answer({ data: [{ type: "person", id: "x" }] } as never),
  );
  expect(first).toHaveProperty("checked", false);
  expect(screen.queryByRole("button", { name: "Clear selection" })).toBeNull();
});

it("Select all that is answered after the selection changed selects nothing", async () => {
  list([person("p1", 0), person("p2", 0)], 60);
  let answer = (_: never) => {};
  vi.mocked(fetchGroupedIds).mockReturnValue(
    new Promise((resolve) => (answer = resolve)),
  );
  open();
  const first = await screen.findByRole("checkbox", { name: /Person p1/ });
  fireEvent.click(first);
  fireEvent.click(screen.getByRole("checkbox", { name: /Person p2/ }));
  fireEvent.click(screen.getByRole("button", { name: /Select all 60/ }));
  fireEvent.click(first);
  await act(async () =>
    answer({ data: [{ type: "person", id: "x" }] } as never),
  );
  expect(first).toHaveProperty("checked", false);
});
