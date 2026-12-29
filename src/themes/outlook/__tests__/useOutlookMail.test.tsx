import { act, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fetchGroupedPeople,
  markItemsUnread,
  undoMailState,
  updateMailState,
} from "@/lib/api";
import { showToast } from "@/lib/toast";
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
  undoMailState: vi.fn(async () => {}),
  updateMailState: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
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

async function open() {
  const { result } = renderHook(useOutlookMail, {
    wrapper: ({ children }) => (
      <MemoryRouter initialEntries={["/?label=support@acme.dev"]}>
        <OutlookProvider onTrayCompose={() => {}}>{children}</OutlookProvider>
      </MemoryRouter>
    ),
  });
  await act(async () => {});
  return result;
}

it("unread is for the inbox and the folder of the list, and loads it again when a row was left", async () => {
  vi.mocked(markItemsUnread).mockResolvedValue({
    items: [{ type: "person", id: "p1" }],
    emailIds: ["em_1"],
  });
  const result = await open();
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

it("the Undo button does nothing after Ctrl+Z undid the action", async () => {
  vi.mocked(updateMailState).mockResolvedValue({ data: [], undo: [] });
  const result = await open();
  const [row] = result.current.list.items;
  await act(async () =>
    result.current.ops.archive([{ ...row, hasReceived: true }]),
  );
  const { action } = vi.mocked(showToast).mock.lastCall![0];
  await act(() => result.current.undo());
  await act(async () => action!.onClick(() => {}));
  expect(undoMailState).toHaveBeenCalledTimes(1);
});
