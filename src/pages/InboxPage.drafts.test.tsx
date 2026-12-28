import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Draft, DraftInput } from "@/lib/api";

/**
 * Drafts in the default layout, with the real dashboard and composer: the
 * composer doesn't cover the list, so another draft can be opened while one is
 * open. `drafts` stands for the server's table, one row per context key.
 */
const drafts = vi.hoisted(() => new Map<string, Draft>());
const api = vi.hoisted(() => ({
  fetchGroupedPeople: vi.fn(),
  fetchStats: vi.fn(),
  fetchDraftList: vi.fn(),
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
  publishDraft: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/hooks/useRealtimeUpdates", () => ({ useRealtimeUpdates: vi.fn() }));
vi.mock("@/components/shell/PortalShell", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/SendingPausedBanner", () => ({ default: () => null }));
vi.mock("@/webmcp/registerTools", () => ({ WebMcpTools: () => null }));
vi.mock("@/components/TiptapEditor", () => ({
  default: ({
    content,
    onUpdate,
  }: {
    content: string;
    onUpdate: (html: string, text: string) => void;
  }) => (
    <textarea
      aria-label="Message"
      value={content}
      onChange={(e) => onUpdate(e.target.value, e.target.value)}
    />
  ),
}));

import DashboardLayout from "@/components/DashboardLayout";
import InboxPage from "@/pages/InboxPage";

function putDraft(input: DraftInput): Draft {
  const row: Draft = {
    id: input.contextKey,
    contextKey: input.contextKey,
    fromAddress: input.fromAddress ?? null,
    toAddress: input.to || null,
    cc: input.cc?.length ? input.cc : null,
    subject: input.subject || null,
    bodyHtml: input.bodyHtml || null,
    bodyText: input.bodyText || null,
    replyToEmailId: null,
    updatedAt: 1_800_000_000,
  };
  drafts.set(row.contextKey, row);
  return row;
}

function renderDrafts() {
  render(
    <MemoryRouter initialEntries={["/?drafts=1"]}>
      <Routes>
        <Route element={<DashboardLayout />}>
          <Route path="/" element={<InboxPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const field = (label: string) =>
  screen.getByLabelText<HTMLInputElement>(label).value;
const openDraft = async (text: string) =>
  fireEvent.click(
    (await screen.findByText(text)).closest<HTMLElement>(
      '[data-testid="unsent-draft"]',
    )!,
  );
/** Longer than the 1.5 s the composer waits before it saves. */
const autosave = () => act(() => new Promise<void>((r) => setTimeout(r, 1700)));

describe("unsent messages in Drafts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    drafts.clear();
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
      data: [],
      total: 0,
      page: 1,
      limit: 40,
      aggregates: {
        unreadRowCount: 0,
        attachmentRowCount: 0,
        multiInboxRowCount: 0,
        totalUnreadEmails: 0,
      },
    });
    api.fetchDraftList.mockImplementation(async () => ({
      drafts: [...drafts.values()],
    }));
    api.fetchDraft.mockImplementation(async (key) => drafts.get(key) ?? null);
    api.saveDraft.mockImplementation(async (input) => putDraft(input));
    api.deleteDraft.mockImplementation(async (key) => {
      drafts.delete(key);
    });
    api.publishDraft.mockResolvedValue(undefined);

    putDraft({
      contextKey: "draft:ann",
      fromAddress: "support@example.test",
      to: "ann@example.test",
      cc: [{ email: "lawyer@example.test", name: null }],
      subject: "For Ann",
      bodyHtml: "Text for Ann",
    });
    putDraft({
      contextKey: "draft:notes",
      fromAddress: "support@example.test",
      bodyHtml: "Private notes",
    });
  });

  it("gives a draft nothing of the one that was open before it", async () => {
    renderDrafts();
    await openDraft("For Ann");
    await waitFor(() => expect(field("Subject")).toBe("For Ann"));

    await openDraft("(no subject)");
    await waitFor(() => expect(field("Message")).toBe("Private notes"));
    await autosave();

    expect([field("To"), field("Subject")]).toEqual(["", ""]);
    expect(drafts.get("draft:notes")).toMatchObject({
      toAddress: null,
      cc: null,
      subject: null,
      bodyHtml: "Private notes",
    });
  });

  it("doesn't write the open draft over one that could not be read", async () => {
    renderDrafts();
    await openDraft("For Ann");
    await waitFor(() => expect(field("Subject")).toBe("For Ann"));

    api.fetchDraft.mockRejectedValue(new Error("offline"));
    await openDraft("(no subject)");
    await autosave();

    expect(drafts.get("draft:notes")?.bodyHtml).toBe("Private notes");
  });

  it("drops a draft from the list when it is emptied and closed", async () => {
    renderDrafts();
    await openDraft("(no subject)");
    await waitFor(() => expect(field("Message")).toBe("Private notes"));

    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "" },
    });
    await waitFor(() => expect(drafts.has("draft:notes")).toBe(false), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByText("Close"));

    await waitFor(() => expect(screen.queryByText("(no subject)")).toBeNull());
    expect(screen.getByText("For Ann")).toBeTruthy();
  });
});
