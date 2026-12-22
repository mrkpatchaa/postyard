import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    status = 500;
    code: string | null = null;
  },
  messageEmlUrl: (ref: string) => `/api/messages/${ref}/raw.eml`,
  fetchCase: vi.fn(),
  updateCase: vi.fn(),
  startCase: vi.fn(),
  setMessageState: vi.fn(),
  fetchCasesByMessage: vi.fn(),
  fetchCaseCounts: vi.fn(),
}));
const composerProps = vi.hoisted(() => ({ seen: [] as unknown[] }));

vi.mock("@/lib/api", () => api);
vi.mock("@/components/ReplyComposer", () => ({
  default: (props: { recipients: string[] }) => {
    composerProps.seen.push(props.recipients);
    return <div data-testid="reply-composer" />;
  },
}));

import CaseDetail from "@/components/cases/CaseDetail";

function detailOf(id: string, subject: string) {
  return {
    case: {
      id,
      inbox: "support@example.com",
      status: "open",
      statusChangedAt: 100,
      revision: 1,
      assignedUserId: null,
      snoozedUntil: null,
      lastMessageAt: 100,
      createdAt: 100,
      subject,
      customer: { personId: "p1", email: "carol@example.com", name: "Carol" },
      messageCount: 1,
    },
    messages: [
      {
        ref: `received:${id}-mail`,
        direction: "inbound",
        inbox: "support@example.com",
        personId: "p1",
        conversationId: null,
        messageId: `${id}@example.com`,
        inReplyTo: null,
        from: { email: "carol@example.com", name: "Carol" },
        to: { email: "support@example.com", name: "Support" },
        cc: [],
        subject,
        bodyText: subject,
        bodyHtml: null,
        occurredAt: 100,
        isRead: true,
        source: {
          campaignId: null,
          sequenceId: null,
          sequenceEnrollmentId: null,
        },
        delivery: null,
        state: { seen: true },
      },
    ],
    events: [],
    otherCases: [],
  };
}

function page(caseId: string, refreshKey = 0) {
  return (
    <MemoryRouter>
      <CaseDetail
        visible
        caseId={caseId}
        refreshKey={refreshKey}
        readableInboxes="support@example.com"
        assignees={new Map()}
        senderIdentities={[]}
        internalDomains={[]}
        onBack={() => {}}
        onOpenCase={() => {}}
        onChanged={() => {}}
      />
    </MemoryRouter>
  );
}

describe("CaseDetail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    composerProps.seen = [];
    api.fetchCase.mockImplementation(async (id: string) =>
      detailOf(id, id === "a" ? "Invoice" : "Login"),
    );
    api.setMessageState.mockResolvedValue({});
  });

  it("keeps the case that was opened while an action on the previous one was ending", async () => {
    let finish: () => void = () => {};
    api.updateCase.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const view = render(page("a"));
    await screen.findByRole("heading", { name: "Invoice" });

    fireEvent.click(screen.getByTestId("case-resolve"));
    view.rerender(page("b"));
    await screen.findByRole("heading", { name: "Login" });

    await act(async () => {
      finish();
    });
    await act(async () => {});

    expect(screen.getByRole("heading", { name: "Login" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Invoice" })).toBeNull();
    expect(api.fetchCase.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("hands the composer the same senders when the case is read again", async () => {
    const view = render(page("a"));
    await screen.findByRole("heading", { name: "Invoice" });
    fireEvent.click(screen.getByTestId("case-reply"));
    await screen.findByTestId("reply-composer");

    view.rerender(page("a", 1));
    await act(async () => {});
    await act(async () => {});

    expect(api.fetchCase).toHaveBeenCalledTimes(2);
    expect(composerProps.seen.length).toBeGreaterThan(1);
    // The composer fills its copies in again whenever this array changes.
    expect(new Set(composerProps.seen).size).toBe(1);
  });
});
