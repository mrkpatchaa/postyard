import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatInboxSection from "@/components/ChatInboxSection";
import { sendEmail, type Email } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  replyToEmail: vi.fn(),
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(() => Promise.resolve(null)),
  saveDraft: vi.fn(() => Promise.resolve({})),
  deleteDraft: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [
    { undoSendSeconds: 0, hideSignatures: false },
    () => {},
  ],
}));

const sent = (id: string, change: Partial<Email>): Email => ({
  id,
  type: "sent",
  personId: null,
  recipient: null,
  fromAddress: "support@acme.dev",
  toAddress: "alice@example.com",
  subject: "Quote",
  bodyHtml: null,
  bodyText: `body ${id}`,
  isRead: 1,
  cc: [],
  timestamp: 1_790_000_000,
  ...change,
});

beforeEach(() => {
  sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(sendEmail)
    .mockReset()
    .mockResolvedValue({} as never);
});
afterEach(cleanup);

describe("ChatInboxSection: a conversation where nothing was received", () => {
  const onOpenCompose = vi.fn();
  beforeEach(() => onOpenCompose.mockClear());
  /** `emails`: newest first, as the timeline endpoints describe them. */
  function open(emails: Email[]) {
    render(
      <ChatInboxSection
        group={{
          inbox: "support@acme.dev",
          emails,
          latestTimestamp: 1_790_000_000,
        }}
        // The first of the conversation's participants.
        personEmail="alice@example.com"
        senderResolver={() => null}
        onOpenHtml={() => {}}
        onMarkRead={() => {}}
        onDelete={() => {}}
        onSent={() => {}}
        onOpenCompose={onOpenCompose}
      />,
    );
  }
  const shown = () => screen.getByTestId("chat-recipients").textContent;
  async function typeAndSend() {
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "One more thing" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    });
  }
  async function openInFull() {
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Open in full compose"));
    });
    return onOpenCompose.mock.calls[0][0];
  }

  const older = sent("1", {
    followUpRecipients: [{ email: "alice@example.com", name: null }],
  });
  const toThree = [
    // Scheduled for later: it has not gone out.
    sent("3", {
      toAddress: "eve@example.com",
      subject: "Reminder",
      status: "scheduled",
    }),
    sent("2", {
      toAddress: "bob@example.com",
      cc: [{ email: "help@acme.dev" }, { email: "carol@example.com" }],
      followUpRecipients: [
        { email: "bob@example.com", name: "Bob" },
        { email: "dan@example.com" },
        { email: "carol@example.com" },
      ],
    }),
    older,
  ];
  const people = {
    to: "bob@example.com",
    cc: [{ email: "dan@example.com" }, { email: "carol@example.com" }],
  };

  it("shows and goes on from the subject of that message", async () => {
    open(toThree);
    expect(screen.getByTestId("chat-replying-to").textContent).toBe(
      "Replying to: Quote",
    );
    await typeAndSend();
    expect(vi.mocked(sendEmail).mock.calls[0][0].subject).toBe("Re: Quote");
  });

  it("shows and writes to the people of the last message that went out", async () => {
    open(toThree);
    expect(shown()).toBe(
      "To: bob@example.com · Cc: dan@example.com, carol@example.com",
    );
    await typeAndSend();
    expect(vi.mocked(sendEmail).mock.calls[0][0]).toMatchObject(people);
  });

  it("hands the same people to the full composer", async () => {
    open(toThree);
    expect(await openInFull()).toMatchObject({
      ...people,
      subject: "Re: Quote",
    });
  });

  it.each([
    [
      "the last message names nobody",
      [sent("2", { followUpRecipients: [] }), older],
    ],
    ["no message went out", [sent("2", { status: "failed" })]],
  ])("writes to nobody when %s", async (_, emails) => {
    open(emails);
    expect(shown()).toMatch(/^There is nobody to write to here/);
    await typeAndSend();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await openInFull()).toMatchObject({ to: "", cc: [] });
  });
});
