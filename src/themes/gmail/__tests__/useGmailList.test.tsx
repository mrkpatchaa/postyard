// docs/mailbox-state.md § Folders: Trash hides a row in every folder but
// Trash, All Mail included, so trashing a row there takes it off the list.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useGmailList } from "@/themes/gmail/useGmailList";
import {
  fetchGroupedIds,
  fetchGroupedPeople,
  fetchStats,
  undoMailState,
  updateMailState,
  type GroupedItem,
} from "@/lib/api";
import { showToast } from "@/lib/toast";

vi.mock("@/lib/api", () => ({
  deletePerson: vi.fn(),
  fetchGroupedIds: vi.fn(),
  fetchGroupedPeople: vi.fn(),
  fetchStats: vi.fn(),
  markConversationsRead: vi.fn(),
  markPeopleRead: vi.fn(),
  undoMailState: vi.fn(),
  updateMailState: vi.fn(),
}));
vi.mock("@/hooks/useRealtimeUpdates", () => ({
  useRealtimeUpdates: () => {},
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));

const mFetch = vi.mocked(fetchGroupedPeople);
const mUpdate = vi.mocked(updateMailState);
const mUndo = vi.mocked(undoMailState);

function row(id: string): GroupedItem {
  return {
    type: "person",
    id,
    starred: false,
    pinned: false,
    archivedAt: null,
    snoozedUntil: null,
    trashedAt: null,
    unreadCount: 0,
  } as unknown as GroupedItem;
}

const page = (data: GroupedItem[]) =>
  ({ data, total: data.length }) as unknown as Awaited<
    ReturnType<typeof fetchGroupedPeople>
  >;

beforeEach(() => {
  mFetch.mockReset();
  mUpdate.mockReset();
  mUndo.mockReset();
  vi.mocked(fetchStats).mockResolvedValue(null as never);
});

describe("useGmailList in All Mail", () => {
  it("takes a trashed row off the list, and Undo brings it back", async () => {
    const [a, b] = [row("a"), row("b")];
    mFetch.mockResolvedValue(page([a, b]));
    const undo = [{ kind: "state", refs: ["received:1"], change: {} }];
    mUpdate.mockResolvedValue({ data: [], undo } as never);
    mUndo.mockResolvedValue(undefined);

    const { result } = renderHook(() => useGmailList({ folder: "all" }));
    await waitFor(() => expect(result.current.items).toHaveLength(2));

    // What the server lists for All Mail once `a` is in Trash.
    mFetch.mockResolvedValue(page([b]));
    await act(() => result.current.actions.trash([a]));
    expect(result.current.items.map((it) => it.id)).toEqual(["b"]);
    expect(result.current.total).toBe(1);

    mFetch.mockResolvedValue(page([a, b]));
    act(() => result.current.undoLast());
    await waitFor(() =>
      expect(result.current.items.map((it) => it.id)).toEqual(["a", "b"]),
    );
    expect(mUndo).toHaveBeenCalledWith(undo);
  });
});

describe("Undo in the Gmail layout", () => {
  const steps = (id: string) => [{ kind: "mailbox", refs: [id], change: {} }];
  async function open() {
    mFetch.mockResolvedValue(page([row("a"), row("b")]));
    mUpdate.mockImplementation(
      async ([item]) => ({ data: [], undo: steps(item.id) }) as never,
    );
    mUndo.mockResolvedValue(undefined);
    const { result } = renderHook(() => useGmailList({ folder: "inbox" }));
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    return result;
  }
  const buttons = () =>
    vi.mocked(showToast).mock.calls.flatMap(([toast]) => toast.action ?? []);
  beforeEach(() => vi.mocked(showToast).mockClear());

  it("of a toast is for its own action, once, and leaves the last one's to z", async () => {
    const result = await open();
    await act(() => result.current.actions.archive([row("a")]));
    await act(() => result.current.actions.archive([row("b")]));
    const [first] = buttons();
    await act(async () => first.onClick(() => {}));
    await act(async () => first.onClick(() => {}));
    expect(mUndo.mock.calls).toEqual([[steps("a")]]);

    await act(async () => result.current.undoLast());
    expect(mUndo.mock.calls).toEqual([[steps("a")], [steps("b")]]);
    await act(async () => buttons()[1].onClick(() => {}));
    expect(mUndo).toHaveBeenCalledTimes(2);
  });

  it("is over once an action without one starts", async () => {
    const result = await open();
    await act(() => result.current.actions.archive([row("a")]));
    vi.mocked(fetchGroupedIds).mockReturnValue(new Promise(() => {}));
    act(() => void result.current.actions.markAllRead());
    await act(async () => result.current.undoLast());
    expect(mUndo).not.toHaveBeenCalled();
  });
});
