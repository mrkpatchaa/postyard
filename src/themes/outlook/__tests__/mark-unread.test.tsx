import { act, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchGroupedPeople, markItemsUnread } from "@/lib/api";
import { OutlookProvider } from "@/themes/outlook/context";
import { useOutlookMail } from "@/themes/outlook/useOutlookMail";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<object>()),
  fetchDraftList: vi.fn(async () => ({ drafts: [] })),
  fetchGroupedPeople: vi.fn(async () => ({
    data: [
      { type: "person", id: "p1", unreadCount: 0, recipients: [] },
      { type: "group", id: "g1", unreadCount: 0, participants: [] },
    ],
    total: 2,
  })),
  fetchStats: vi.fn(async () => ({ recipients: [], senderIdentities: [] })),
  markItemsUnread: vi.fn(),
}));
vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({ setPreferences: async () => {} }),
  useLayoutSettings: () => [{}, () => {}],
}));

beforeEach(() =>
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })),
);
afterEach(() => vi.unstubAllGlobals());

it("unread is for the inbox and the folder of the list, and loads it again when a row was left", async () => {
  vi.mocked(markItemsUnread).mockResolvedValue({
    items: [{ type: "person", id: "p1" }],
    emailIds: ["em_1"],
  });
  const { result } = renderHook(useOutlookMail, {
    wrapper: ({ children }) => (
      <MemoryRouter initialEntries={["/?label=support@acme.dev"]}>
        <OutlookProvider onTrayCompose={() => {}}>{children}</OutlookProvider>
      </MemoryRouter>
    ),
  });
  await act(async () => {});
  vi.mocked(fetchGroupedPeople).mockClear();
  const rows = result.current.list.items;
  expect(rows).toHaveLength(2);
  await act(() => result.current.ops.markUnread(rows));
  expect(vi.mocked(markItemsUnread).mock.calls).toEqual([
    [
      [
        { type: "person", id: "p1" },
        { type: "group", id: "g1" },
      ],
      { folder: "inbox", recipient: "support@acme.dev" },
    ],
  ]);
  expect(fetchGroupedPeople).toHaveBeenCalled();
});
