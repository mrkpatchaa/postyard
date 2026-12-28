import { act, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchPersonEmails, markEmailRead } from "@/lib/api";
import { OutlookProvider } from "@/themes/outlook/context";
import { useOutlookMail } from "@/themes/outlook/useOutlookMail";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<object>()),
  fetchDraftList: vi.fn(async () => ({ drafts: [] })),
  fetchGroupedPeople: vi.fn(async () => ({ data: [], total: 0 })),
  fetchPersonEmails: vi.fn(),
  fetchStats: vi.fn(async () => ({ recipients: [], senderIdentities: [] })),
  markEmailRead: vi.fn(async () => {}),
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

it("unread in an inbox is for the newest message of that inbox", async () => {
  const here = { id: "here", type: "received", timestamp: 10, isRead: 1 };
  const elsewhere = { ...here, id: "elsewhere", timestamp: 20 };
  vi.mocked(fetchPersonEmails).mockImplementation(
    async (_id, query) =>
      ({
        emails:
          query?.recipient === "support@acme.dev" ? [here] : [elsewhere, here],
      }) as never,
  );
  const { result } = renderHook(useOutlookMail, {
    wrapper: ({ children }) => (
      <MemoryRouter initialEntries={["/?label=support@acme.dev"]}>
        <OutlookProvider onTrayCompose={() => {}}>{children}</OutlookProvider>
      </MemoryRouter>
    ),
  });
  await act(async () => {});
  await act(() =>
    result.current.ops.markUnread([
      { type: "person", id: "p1", unreadCount: 0 } as never,
    ]),
  );
  expect(vi.mocked(markEmailRead).mock.calls).toEqual([["here", false]]);
});
