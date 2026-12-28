import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchGroupedPeople: vi.fn(),
  fetchStats: vi.fn(),
  addBlock: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1", role: "admin" } } }),
}));
vi.mock("@/hooks/useRealtimeUpdates", () => ({ useRealtimeUpdates: vi.fn() }));

import { ApiError } from "@/lib/api";
import { TOAST_EVENT, type ToastInit } from "@/lib/toast";
import InboxPage from "@/pages/InboxPage";

const person = (id: string) => ({
  type: "person",
  id,
  email: `${id}@example.test`,
  name: id,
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
  latestSubject: "Hello",
  snippet: null,
  category: "primary",
});

it("blocking several senders names the ones that failed", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 503 })),
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  api.fetchStats.mockResolvedValue({
    senderIdentities: [],
    recipients: ["support@example.test"],
  });
  api.fetchGroupedPeople.mockResolvedValue({
    data: ["ann", "bob", "cid"].map(person),
    total: 3,
    page: 1,
    limit: 40,
    aggregates: {
      unreadRowCount: 0,
      attachmentRowCount: 0,
      multiInboxRowCount: 0,
      totalUnreadEmails: 0,
    },
  });
  api.addBlock.mockImplementation(async ({ value }: { value: string }) => {
    if (value.startsWith("bob")) throw new Error("offline");
    if (value.startsWith("cid")) {
      throw new ApiError("Blocked.", 500, "MARK_READ_FAILED");
    }
  });
  const toasts: ToastInit[] = [];
  window.addEventListener(TOAST_EVENT, (event) =>
    toasts.push((event as CustomEvent<ToastInit>).detail),
  );

  render(<InboxPage />, { wrapper: MemoryRouter });
  await screen.findByText("ann");
  for (const box of screen.getAllByRole("checkbox", {
    name: /^Select (ann|bob|cid)/,
  })) {
    fireEvent.click(box);
  }
  fireEvent.click(screen.getAllByRole("button", { name: "Block" })[0]);

  await waitFor(() => expect(toasts).toHaveLength(2));
  expect(toasts[0].message).toBe("Couldn't block 1 of 3");
  expect(toasts[0].description).toBe("bob@example.test");
  expect(toasts[1].description).toContain("cid@example.test");
  expect(toasts[1].description).not.toContain("ann@example.test");
});
