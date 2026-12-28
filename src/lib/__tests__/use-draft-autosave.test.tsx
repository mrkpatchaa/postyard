import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useDraftAutosave, type DraftValues } from "@/lib/use-draft-autosave";
import {
  fetchDraft,
  saveDraft,
  deleteDraft,
  publishDraft,
  type Draft,
} from "@/lib/api";

vi.mock("@/lib/api", () => ({
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
  publishDraft: vi.fn(),
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));

const mFetch = vi.mocked(fetchDraft);
const mSave = vi.mocked(saveDraft);
const mDelete = vi.mocked(deleteDraft);
const mPublish = vi.mocked(publishDraft);

type Props = Parameters<typeof useDraftAutosave>[0];
const baseProps = (over: Partial<Props> = {}): Props => ({
  contextKey: "compose",
  enabled: true,
  isEmpty: false,
  restore: false,
  values: { to: "a@b.com", subject: "Hi", bodyHtml: "<p>x</p>" } as DraftValues,
  onRestore: () => {},
  debounceMs: 1000,
  ...over,
});

beforeEach(() => {
  sessionStorage.clear();
  mFetch.mockReset().mockResolvedValue(null);
  mSave.mockReset().mockResolvedValue({} as Draft);
  mDelete.mockReset().mockResolvedValue(true);
  mPublish.mockReset().mockResolvedValue({ status: "published" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useDraftAutosave", () => {
  it("debounced-saves when there's content", async () => {
    vi.useFakeTimers();
    renderHook((p: Props) => useDraftAutosave(p), {
      initialProps: baseProps(),
    });
    expect(mSave).not.toHaveBeenCalled(); // not until the debounce elapses
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(mSave).toHaveBeenCalledWith({
      contextKey: "compose",
      to: "a@b.com",
      subject: "Hi",
      bodyHtml: "<p>x</p>",
      replaces: null,
    });
  });

  it("does not save an empty draft", () => {
    vi.useFakeTimers();
    renderHook((p: Props) => useDraftAutosave(p), {
      initialProps: baseProps({ isEmpty: true, values: {} }),
    });
    act(() => vi.advanceTimersByTime(1000));
    expect(mSave).not.toHaveBeenCalled();
  });

  it("restores a saved draft on open", async () => {
    const draft: Draft = {
      id: "d1",
      contextKey: "compose",
      fromAddress: null,
      toAddress: "restored@x.com",
      cc: null,
      subject: "Restored",
      bodyHtml: "<p>restored</p>",
      bodyText: "restored",
      replyToEmailId: null,
      updatedAt: 1,
    };
    mFetch.mockResolvedValue(draft);
    const onRestore = vi.fn();
    renderHook((p: Props) => useDraftAutosave(p), {
      initialProps: baseProps({
        restore: true,
        isEmpty: true,
        values: {},
        onRestore,
      }),
    });
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith(draft));
    expect(mFetch).toHaveBeenCalledWith("compose");
  });

  it("keeps (flushes) the draft when the composer closes", async () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((p: Props) => useDraftAutosave(p), {
      initialProps: baseProps(),
    });
    mSave.mockClear();
    // Close: enabled → false. The final state is flushed, not discarded.
    await act(async () => rerender(baseProps({ enabled: false })));
    expect(mSave).toHaveBeenCalledWith({
      contextKey: "compose",
      to: "a@b.com",
      subject: "Hi",
      bodyHtml: "<p>x</p>",
      replaces: null,
    });
    expect(mDelete).not.toHaveBeenCalled();
  });

  it("clear() deletes the draft and the following close does not re-save it", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook((p: Props) => useDraftAutosave(p), {
      initialProps: baseProps(),
    });
    // Simulate a send: content was autosaved, then cleared.
    await act(() => vi.advanceTimersByTimeAsync(1000));
    mSave.mockClear();
    mDelete.mockClear();
    await act(() => result.current.clear());
    expect(mDelete).toHaveBeenCalledWith("compose", expect.anything());
    // Closing afterwards must NOT resurrect the just-sent draft.
    act(() => rerender(baseProps({ enabled: false })));
    expect(mSave).not.toHaveBeenCalled();
  });

  describe("shared drafts: publishing to JMAP", () => {
    it("publishes after the idle time, and an edit restarts the wait", async () => {
      vi.useFakeTimers();
      const { rerender } = renderHook((p: Props) => useDraftAutosave(p), {
        initialProps: baseProps({ publishIdleMs: 60_000 }),
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(mSave).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      rerender(
        baseProps({
          publishIdleMs: 60_000,
          values: { to: "a@b.com", subject: "Hi again", bodyHtml: "<p>x</p>" },
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(59_000);
      });
      expect(mPublish).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(mPublish).toHaveBeenCalledTimes(1);
      expect(mPublish).toHaveBeenCalledWith("compose");
    });

    it("publishes after the final save when the composer closes", async () => {
      const { rerender } = renderHook((p: Props) => useDraftAutosave(p), {
        initialProps: baseProps(),
      });
      rerender(baseProps({ enabled: false }));
      await waitFor(() => expect(mPublish).toHaveBeenCalledWith("compose"));
      expect(mSave.mock.invocationCallOrder[0]).toBeLessThan(
        mPublish.mock.invocationCallOrder[0],
      );
    });

    it("never publishes after a send cleared the draft", async () => {
      vi.useFakeTimers();
      const { result, rerender } = renderHook(
        (p: Props) => useDraftAutosave(p),
        { initialProps: baseProps({ publishIdleMs: 60_000 }) },
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      await act(() => result.current.clear());
      rerender(baseProps({ enabled: false, publishIdleMs: 60_000 }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(mPublish).not.toHaveBeenCalled();
    });
  });

  describe("text the server never confirmed", () => {
    const copies = () =>
      Object.keys(sessionStorage).filter((k) => k.startsWith("postyard:"));

    it("comes back when the composer opens again", async () => {
      mSave.mockRejectedValue(new Error("offline"));
      const first = renderHook((p: Props) => useDraftAutosave(p), {
        initialProps: baseProps(),
      });
      await act(async () => first.unmount());

      const onRestore = vi.fn();
      renderHook((p: Props) => useDraftAutosave(p), {
        initialProps: baseProps({
          restore: true,
          isEmpty: true,
          values: {},
          onRestore,
        }),
      });
      await waitFor(() => expect(onRestore).toHaveBeenCalled());
      expect(onRestore.mock.calls[0]![0]).toMatchObject({
        toAddress: "a@b.com",
        subject: "Hi",
        bodyHtml: "<p>x</p>",
      });
    });

    it("leaves no copy behind once a save is confirmed", async () => {
      vi.useFakeTimers();
      let confirm = () => {};
      mSave.mockReturnValueOnce(
        new Promise((r) => (confirm = () => r({} as Draft))),
      );
      renderHook((p: Props) => useDraftAutosave(p), {
        initialProps: baseProps(),
      });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(copies()).toHaveLength(1);
      await act(async () => confirm());
      expect(copies()).toHaveLength(0);
    });

    it("saves one at a time, so the newest text is the last to land", async () => {
      vi.useFakeTimers();
      const answers: Array<() => void> = [];
      const landed: Array<string | undefined> = [];
      mSave.mockImplementation(
        (input) =>
          new Promise((r) =>
            answers.push(() => {
              landed.push(input.subject);
              r({} as Draft);
            }),
          ),
      );
      const { rerender } = renderHook((p: Props) => useDraftAutosave(p), {
        initialProps: baseProps({ values: { subject: "old" } }),
      });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      rerender(baseProps({ values: { subject: "new" } }));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      // The server answers the last request it got first.
      while (answers.length) await act(async () => answers.pop()!());
      expect(landed).toEqual(["old", "new"]);
      expect(copies()).toHaveLength(0);
    });
  });
});
