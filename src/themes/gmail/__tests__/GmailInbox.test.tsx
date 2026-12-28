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
  fetchPersonEmails,
  markEmailRead,
  markEmailsRead,
  markPeopleRead,
} from "@/lib/api";
import GmailInbox from "@/themes/gmail/GmailInbox";

/** What the read actions and "Select all" of the Gmail list are made to. */
vi.mock("@/lib/api", async (original) => ({
  ...(await original<object>()),
  fetchGroupedIds: vi.fn(),
  fetchGroupedPeople: vi.fn(),
  fetchPersonEmails: vi.fn(),
  fetchDraftList: vi.fn(async () => ({ drafts: [] })),
  fetchStats: vi.fn(async () => ({
    recipients: ["support@acme.dev", "sales@acme.dev"],
    senderIdentities: [],
  })),
  markEmailRead: vi.fn(async () => {}),
  markEmailsRead: vi.fn(async () => {}),
  markPeopleRead: vi.fn(),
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
const received = (id: string, timestamp: number, isRead: number) => ({
  id,
  type: "received",
  fromAddress: "p1@example.com",
  recipient: "support@acme.dev",
  timestamp,
  isRead,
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
  expect(markEmailRead).not.toHaveBeenCalled();
});

it("unread in an inbox is for its newest message, and Undo for that one only", async () => {
  list([person("p1", 0)]);
  vi.mocked(fetchPersonEmails).mockImplementation(
    async (_id, query) =>
      ({
        emails:
          query?.recipient === "support@acme.dev"
            ? [received("here", 10, 1)]
            : [received("elsewhere", 20, 1), received("here", 10, 1)],
      }) as never,
  );
  open("/?label=support@acme.dev");
  fireEvent.click(await screen.findByRole("checkbox", { name: /Person p1/ }));
  press("U", true);
  await waitFor(() =>
    expect(vi.mocked(markEmailRead).mock.calls).toEqual([["here", false]]),
  );
  // The list shows the change, and with it the Undo.
  await act(async () => {});
  press("z");
  await waitFor(() =>
    expect(markEmailsRead).toHaveBeenCalledWith(["here"], true),
  );
  expect(markPeopleRead).not.toHaveBeenCalled();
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
