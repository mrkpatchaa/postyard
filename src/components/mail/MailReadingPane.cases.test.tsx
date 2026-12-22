import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  messageEmlUrl: (ref: string) => `/api/messages/${ref}/raw.eml`,
  fetchSuggestedReply: vi.fn(),
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  useSuggestedReply: vi.fn(),
  dismissSuggestedReply: vi.fn(),
}));

vi.mock("@/lib/api", () => api);
const cases = vi.hoisted(() => ({ inboxes: new Set<string>() }));
vi.mock("@/hooks/useCaseCounts", () => ({
  useCaseInboxes: () => cases.inboxes,
  useHasCases: () => cases.inboxes.size > 0,
  refreshCaseCounts: () => {},
}));
vi.mock("@/components/cases/CaseLabel", () => ({ default: () => null }));
vi.mock("@/components/ReplyComposer", () => ({
  default: () => <div data-testid="reply-composer" />,
}));

import MailReadingPane from "@/components/mail/MailReadingPane";

const inbound = {
  ref: "received:email-1",
  direction: "inbound",
  inbox: "support@example.com",
  personId: "person-1",
  conversationId: null,
  messageId: "email-1@example.com",
  inReplyTo: null,
  from: { email: "noreply@acme.com", name: "Notifier" },
  to: { email: "support@example.com", name: "Support" },
  cc: [],
  subject: "Ticket update",
  bodyText: "Your ticket changed",
  bodyHtml: null,
  occurredAt: 1_800_000_000,
  isRead: false,
  source: {
    campaignId: null,
    sequenceId: null,
    sequenceEnrollmentId: null,
  },
  delivery: null,
  attachmentCount: 0,
  state: {
    seen: false,
    starredAt: null,
    archivedAt: null,
    spamAt: null,
    trashedAt: null,
    mailboxIds: [],
    conversationKey: "p:person-1",
    snoozedUntil: null,
  },
} as any;

function renderPane(message: unknown) {
  const noop = () => {};
  return render(
    <MailReadingPane
      visible
      selectedRef="received:email-1"
      selectedMessage={message as any}
      actionBusyRef={null}
      replyRequestKey={0}
      mailboxes={[]}
      senderIdentities={[]}
      internalDomains={[]}
      onBack={noop}
      onToggleStar={noop}
      onToggleArchive={noop}
      onToggleSpam={noop}
      onToggleTrash={noop}
      onSnooze={noop}
      onAssign={noop}
      onMoveToMailbox={noop}
      onRemoveFromCurrentMailbox={noop}
      onOpenCustomer={noop}
      onRefresh={noop}
    />,
  );
}

describe("MailReadingPane in an inbox with support cases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.fetchSuggestedReply.mockResolvedValue(null);
    cases.inboxes = new Set();
  });

  it("leaves owner and snooze to the case", () => {
    renderPane(inbound);
    expect(screen.getByTestId("mail-assign-menu")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Snooze" })).toBeTruthy();

    cases.inboxes = new Set(["support@example.com"]);
    renderPane(inbound);
    expect(screen.getAllByTestId("mail-assign-menu")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Snooze" })).toHaveLength(1);
  });
});
