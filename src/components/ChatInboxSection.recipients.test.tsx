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

describe("ChatInboxSection: a group where nothing was received", () => {
  const onOpenCompose = vi.fn();
  function open() {
    render(
      <ChatInboxSection
        group={{
          inbox: "support@acme.dev",
          emails: [
            sent("2", {
              toAddress: "Bob <bob@example.com>, dan@example.com",
              cc: [
                { email: "Support@acme.dev" },
                { email: "carol@example.com", name: "Carol" },
              ],
            }),
            sent("1", {}),
          ],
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
  const people = {
    to: "bob@example.com",
    cc: [
      { email: "dan@example.com" },
      { email: "carol@example.com", name: "Carol" },
    ],
  };

  it("shows and writes to the people of the last sent message", async () => {
    open();
    expect(screen.getByTestId("chat-recipients").textContent).toBe(
      "To: bob@example.com · Cc: dan@example.com, carol@example.com",
    );
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "One more thing" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(vi.mocked(sendEmail).mock.calls[0][0]).toMatchObject(people);
  });

  it("hands the same people to the full composer", async () => {
    open();
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Open in full compose"));
    });
    expect(onOpenCompose.mock.calls[0][0]).toMatchObject({
      ...people,
      subject: "Re: Quote",
    });
  });
});
