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

const mail = (id: string, change: Partial<Email>): Email => ({
  id,
  type: "sent",
  personId: "p1",
  recipient: null,
  fromAddress: "support@acme.dev",
  toAddress: "buyer@example.com",
  subject: null,
  bodyHtml: null,
  bodyText: `body ${id}`,
  isRead: 1,
  cc: [],
  timestamp: 1_790_000_000,
  ...change,
});

/** `emails` newest first, as the app has them. */
function open(emails: Email[]) {
  render(
    <ChatInboxSection
      group={{
        inbox: "support@acme.dev",
        emails,
        latestTimestamp: emails[0].timestamp,
      }}
      personEmail="buyer@example.com"
      people={[{ email: "buyer@example.com", name: "Henry Park" }]}
      onOpenHtml={() => {}}
      onMarkRead={() => {}}
      onDelete={() => {}}
      onSent={() => {}}
    />,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(sendEmail)
    .mockReset()
    .mockResolvedValue({} as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("ChatInboxSection: a quick message where nothing was received", () => {
  it.each([
    ["Your invoice", "Re: Your invoice"],
    ["Re: Your invoice", "Re: Your invoice"],
    [null, "(no subject)"],
  ])("after a sent message about %s, goes out as %s", async (last, subject) => {
    open([
      mail("2", {
        subject: last,
        followUpRecipients: [{ email: "buyer@example.com" }],
      }),
      mail("1", { subject: "Older" }),
    ]);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "One more thing" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(vi.mocked(sendEmail).mock.calls[0][0]).toMatchObject({
      to: "buyer@example.com",
      subject,
    });
  });
});

describe("ChatInboxSection: who wrote each message", () => {
  it("names each message by its author and its time", () => {
    const at = new Date(new Date().getFullYear(), 0, 2, 6, 18);
    const timestamp = at.getTime() / 1000;
    open([
      mail("3", { timestamp }),
      mail("2", {
        type: "received",
        fromAddress: "ann@example.com",
        timestamp,
      }),
      mail("1", {
        type: "received",
        fromAddress: "Buyer@example.com",
        timestamp,
      }),
    ]);
    const stamp = at.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    for (const author of ["Henry Park", "ann@example.com", "You"])
      screen.getByRole("article", { name: `${author}, ${stamp}` });
  });
});

describe("ChatInboxSection: the day above the messages", () => {
  it.each([
    ["clocks back", new Date(2026, 9, 26, 9)],
    ["clocks forward", new Date(2026, 2, 30, 9)],
  ])("is Yesterday for the Sunday of the change (%s)", (_, base) => {
    vi.stubEnv("TZ", "Europe/Paris");
    const [y, m, d] = [base.getFullYear(), base.getMonth(), base.getDate()];
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(y, m, d, 9) });
    const at = (day: number, hour: number) =>
      new Date(y, m, day, hour).getTime() / 1000;
    open([
      mail("2", { timestamp: at(d - 1, 12) }),
      mail("1", { timestamp: at(d - 2, 12) }),
    ]);
    expect(screen.getByText("Yesterday")).toBeTruthy();
    expect(screen.getByText("Saturday")).toBeTruthy();
  });
});
