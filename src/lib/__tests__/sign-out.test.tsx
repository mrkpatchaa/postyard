import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.unmock("@/lib/auth-client");
// What the client's session store tells its listeners.
const store = vi.hoisted(() => ({
  tell: (_: { data: { user: { id: string } } | null; error?: unknown }) => {},
  signOut: async (): Promise<unknown> => ({
    data: { success: true },
    error: null,
  }),
}));
vi.mock("better-auth/react", () => ({
  createAuthClient: () => ({
    signOut: () => store.signOut(),
    useSession: () => ({ data: { user: { id: "u1" } } }),
    $store: {
      listen: (_: string, listener: typeof store.tell) => {
        store.tell = listener;
      },
    },
  }),
}));
vi.mock("@/lib/api", () => ({
  fetchDraft: vi.fn(async () => null),
  saveDraft: vi.fn().mockRejectedValue(new Error("offline")),
  deleteDraft: vi.fn(),
  publishDraft: vi.fn(),
}));

import {
  deleteDraft,
  fetchDraft,
  publishDraft,
  saveDraft,
  type Draft,
} from "@/lib/api";
import { signOut } from "@/lib/auth-client";
import { sendWithUndo } from "@/lib/undo-send";
import { copyOwner } from "@/lib/draft-copy";
import { saveText } from "@/lib/unsent-text";
import { useDraftAutosave } from "@/lib/use-draft-autosave";

beforeEach(() => sessionStorage.clear());

it("signing out drops the text kept in the tab, and an open composer writes no more", async () => {
  const kept = () =>
    Object.keys(sessionStorage).filter((key) => key.startsWith("postyard:"));
  const composer = renderHook(() =>
    useDraftAutosave({
      contextKey: "compose",
      enabled: true,
      isEmpty: false,
      restore: false,
      values: { bodyHtml: "<p>private</p>" },
      onRestore: () => {},
    }),
  );
  window.dispatchEvent(new Event("pagehide"));
  expect(kept()).toHaveLength(1);

  await act(async () => void (await signOut()));
  expect(kept()).toEqual([]);
  window.dispatchEvent(new Event("pagehide"));
  await act(async () => composer.unmount());
  expect(kept()).toEqual([]);
});

it("text kept in the tab comes back after a sign-out that failed", async () => {
  const compose = (restore: boolean, onRestore: (draft: Draft) => void) =>
    renderHook(() =>
      useDraftAutosave({
        contextKey: "compose",
        enabled: true,
        isEmpty: restore,
        restore,
        values: { bodyHtml: restore ? "" : "<p>typed offline</p>" },
        onRestore,
      }),
    );
  const first = compose(false, () => {});
  await act(async () => first.unmount());

  const works = store.signOut;
  store.signOut = () => Promise.reject(new TypeError("Failed to fetch"));
  try {
    await expect(signOut()).rejects.toThrow("Failed to fetch");
  } finally {
    store.signOut = works;
  }

  const onRestore = vi.fn();
  const again = compose(true, onRestore);
  expect(onRestore).toHaveBeenCalledWith(
    expect.objectContaining({ bodyHtml: "<p>typed offline</p>" }),
  );
  await act(async () => again.unmount());
  vi.mocked(deleteDraft).mockClear();
});

// The cookies can be another user's by then (a sign-in in another tab).
it("a draft request still waiting at sign-out is never made", async () => {
  vi.useFakeTimers();
  try {
    let answer = () => {};
    vi.mocked(saveDraft)
      .mockReset()
      .mockResolvedValue({} as Draft)
      .mockReturnValueOnce(
        new Promise((resolve) => (answer = () => resolve({} as Draft))),
      );
    const composer = renderHook(
      ({ bodyHtml }) =>
        useDraftAutosave({
          contextKey: "compose",
          enabled: true,
          isEmpty: false,
          restore: false,
          values: { bodyHtml },
          onRestore: () => {},
        }),
      { initialProps: { bodyHtml: "<p>held</p>" } },
    );
    await act(() => vi.advanceTimersByTimeAsync(2000));
    composer.rerender({ bodyHtml: "<p>waiting</p>" });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(saveDraft).toHaveBeenCalledTimes(1);

    await act(async () => void (await signOut()));
    await act(async () => answer());
    await act(async () => composer.unmount());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(deleteDraft).not.toHaveBeenCalled();
    expect(publishDraft).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("a message in its Undo delay at sign-out is never sent, and says so", async () => {
  vi.useFakeTimers();
  const toasts: string[] = [];
  const onToast = (e: Event) =>
    toasts.push((e as CustomEvent<{ message: string }>).detail.message);
  window.addEventListener("postyard:toast", onToast);
  try {
    const send = vi.fn(async () => {});
    sendWithUndo({ seconds: 5, send, onUndo: () => {} });
    await signOut();
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toBe("Message not sent");
  } finally {
    window.removeEventListener("postyard:toast", onToast);
    vi.useRealTimers();
  }
});

it("another user's session stops an open composer, and keeps its text for its author", async () => {
  vi.useFakeTimers();
  try {
    let answer = () => {};
    vi.mocked(saveDraft)
      .mockReset()
      .mockResolvedValue({} as Draft)
      .mockReturnValueOnce(
        new Promise((resolve) => (answer = () => resolve({} as Draft))),
      );
    const kept = () =>
      Object.keys(sessionStorage).filter((key) => key.startsWith("postyard:"));
    store.tell({ data: { user: { id: "u1" } } });
    const composer = renderHook(
      ({ bodyHtml }) =>
        useDraftAutosave({
          contextKey: "compose",
          enabled: true,
          isEmpty: false,
          restore: false,
          values: { bodyHtml },
          onRestore: () => {},
        }),
      { initialProps: { bodyHtml: "<p>held</p>" } },
    );
    await act(() => vi.advanceTimersByTimeAsync(2000));
    composer.rerender({ bodyHtml: "<p>waiting</p>" });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    store.tell({ data: null });
    expect(kept()).toHaveLength(1);

    store.tell({ data: { user: { id: "u2" } } });
    expect(kept()).toEqual(["postyard:draft:u1:compose"]);
    expect(sessionStorage.getItem(kept()[0])).toContain("waiting");
    await act(async () => answer());
    await act(async () => composer.unmount());
    expect(saveDraft).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

// Signed out in another tab: this one hears of it from its session.
it.each([
  ["no session", null],
  ["another user", { user: { id: "u2" } }],
])(
  "%s ends the Undo delay, and the message goes back to its composer",
  async (_, data) => {
    vi.useFakeTimers();
    try {
      store.tell({ data: { user: { id: "u1" } } });
      const send = vi.fn(async () => {});
      const onUndo = vi.fn();
      sendWithUndo({ seconds: 5, send, onUndo });
      // The session could not be read: that says nothing.
      store.tell({ data: null, error: new Error("offline") });
      expect(onUndo).not.toHaveBeenCalled();
      store.tell({ data });
      expect(onUndo).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

// Another user signs in while a composer's request waits for an earlier one.
it.each(["a save", "a delete", "the save of a sent reply"])(
  "%s that waits for the slot's draft is not made for the next user",
  async (what) => {
    vi.useFakeTimers();
    try {
      let answer = () => {};
      const there = { contextKey: "compose", bodyHtml: "<p>older</p>" };
      vi.mocked(saveDraft)
        .mockReset()
        .mockResolvedValue({} as Draft);
      for (const request of [deleteDraft, publishDraft])
        vi.mocked(request)
          .mockReset()
          .mockResolvedValue(undefined as never);
      vi.mocked(fetchDraft).mockReturnValueOnce(
        new Promise(
          (resolve) => (answer = () => resolve(there as unknown as Draft)),
        ),
      );
      store.tell({ data: { user: { id: "u1" } } });
      const values = { bodyHtml: "<p>older</p>" };
      if (what === "the save of a sent reply")
        void saveText(
          { owner: copyOwner("u1"), slot: "reply:em_1", known: [] },
          values,
        ).catch(() => {});
      else {
        const composer = renderHook(() =>
          useDraftAutosave({
            contextKey: "compose",
            enabled: true,
            isEmpty: false,
            restore: false,
            values,
            onRestore: () => {},
          }),
        );
        await act(async () => {
          if (what === "a save") composer.unmount();
          else {
            window.dispatchEvent(new Event("pagehide"));
            void composer.result.current.clear().catch(() => {});
          }
        });
      }
      expect(fetchDraft).toHaveBeenCalled();
      store.tell({ data: { user: { id: "u2" } } });
      await act(async () => answer());
      await vi.advanceTimersByTimeAsync(120_000);
      expect(saveDraft).not.toHaveBeenCalled();
      expect(deleteDraft).not.toHaveBeenCalled();
      expect(publishDraft).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

// Last in this file: it loads the modules anew, and the session then tells the
// new ones only.
it("recent searches go with a sign-out, and with another person's sign-in", async () => {
  const keys = [
    "saasmail.gmail.recentSearches",
    "saasmail.outlook.recentSearches",
  ];
  const search = () =>
    keys.forEach((key) => localStorage.setItem(key, '["refund"]'));
  const kept = () => keys.filter((key) => localStorage.getItem(key));

  store.tell({ data: { user: { id: "u1" } } });
  search();
  const works = store.signOut;
  store.signOut = async () => ({ data: null, error: { status: 500 } });
  await signOut();
  store.signOut = works;
  expect(kept()).toEqual(keys);
  await signOut();
  expect(kept()).toEqual([]);

  store.tell({ data: { user: { id: "u1" } } });
  search();
  // The sign-in expired, and the page was loaded again.
  vi.resetModules();
  await import("@/lib/auth-client");
  store.tell({ data: { user: { id: "u1" } } });
  expect(kept()).toEqual(keys);
  store.tell({ data: { user: { id: "u2" } } });
  expect(kept()).toEqual([]);
});
