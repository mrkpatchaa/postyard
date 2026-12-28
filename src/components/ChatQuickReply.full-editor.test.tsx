import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ChatInboxSection from "@/components/ChatInboxSection";
import ComposeModal, { type ComposePrefill } from "@/pages/ComposeModal";
import {
  deleteDraft,
  fetchDraft,
  fetchDraftList,
  fetchEmail,
  replyToEmail,
  saveDraft,
  sendEmail,
  type Email,
} from "@/lib/api";
import { showToast, type ToastInit } from "@/lib/toast";
import { draftTable } from "@/test/draft-table";

/**
 * "Open in full compose" moves a reply to the full editor: it stays a reply to
 * the same message, with one draft, and is in one place (docs/sending.md).
 */
vi.mock("@/lib/api", () => ({
  replyToEmail: vi.fn(),
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(),
  fetchDraftList: vi.fn(),
  fetchEmail: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
  publishDraft: vi.fn(async () => {}),
  fetchStats: vi.fn(async () => ({
    recipients: ["support@acme.dev"],
    senderIdentities: [],
  })),
  fetchTemplates: vi.fn(async () => []),
  fetchGroupedPeople: vi.fn(async () => ({ data: [] })),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [{ undoSendSeconds: 30 }, () => {}],
}));
vi.mock("@/components/TiptapEditor", () => ({
  default: ({
    content,
    onUpdate,
  }: {
    content: string;
    onUpdate: (html: string, text: string) => void;
  }) => (
    <textarea
      data-testid="editor"
      value={content}
      onChange={(e) => onUpdate(`<p>${e.target.value}</p>`, e.target.value)}
    />
  ),
}));

const received: Email = {
  id: "em_1",
  type: "received",
  personId: null,
  recipient: "support@acme.dev",
  fromAddress: "buyer@example.com",
  toAddress: null,
  subject: "Invoice",
  bodyHtml: null,
  bodyText: "hi",
  isRead: 1,
  cc: [],
  timestamp: 1_790_000_000,
};

const newerMail: Email = { ...received, id: "em_2", bodyText: "any news?" };

function Page({
  newer = false,
  emails = newer ? [newerMail, received] : [received],
}: {
  newer?: boolean;
  emails?: Email[];
}) {
  const [state, setState] = useState<{
    open: boolean;
    prefill: ComposePrefill | null;
    slot: string;
  }>({ open: false, prefill: null, slot: "compose" });
  const open = (prefill?: ComposePrefill, slot = "compose") =>
    setState({ open: true, prefill: prefill ?? null, slot });
  return (
    <>
      <div data-testid="chat">
        <ChatInboxSection
          group={{
            inbox: "support@acme.dev",
            emails,
            latestTimestamp: 1_790_000_000,
          }}
          personEmail="buyer@example.com"
          conversationKey="buyer@example.com"
          onOpenHtml={() => {}}
          onMarkRead={() => {}}
          onDelete={() => {}}
          onSent={() => {}}
          onOpenCompose={open}
        />
      </div>
      <ComposeModal
        open={state.open}
        prefill={state.prefill}
        contextKey={state.slot}
        onClose={() =>
          setState({ open: false, prefill: null, slot: "compose" })
        }
        onReopen={open}
      />
    </>
  );
}

const table = draftTable();
const { rows } = table;
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = async (el: HTMLElement) => {
  fireEvent.click(el);
  await pass(0);
};
const chat = () => within(screen.getByTestId("chat"));
const box = () => chat().getByRole("textbox") as HTMLTextAreaElement;
const editor = () => screen.getByTestId("editor") as HTMLTextAreaElement;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  rows.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(showToast).mockReset();
  vi.mocked(sendEmail).mockReset();
  vi.mocked(replyToEmail)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(fetchDraft).mockReset().mockImplementation(table.fetchDraft);
  vi.mocked(fetchDraftList).mockImplementation(table.fetchDraftList);
  vi.mocked(fetchEmail).mockResolvedValue(received);
  vi.mocked(saveDraft).mockReset().mockImplementation(table.saveDraft);
  vi.mocked(deleteDraft).mockReset().mockImplementation(table.deleteDraft);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const send = () => click(screen.getByTestId("compose-send-button"));
const close = () => click(screen.getByLabelText("Close and keep draft"));
const unsent = () => chat().queryAllByTestId("open-unsent-reply");
const keys = () =>
  vi.mocked(replyToEmail).mock.calls.map((call) => call[1].idempotencyKey);

it("moves the reply with its files and target, and the box shows where it is", async () => {
  render(<Page />);
  await pass(0);
  fireEvent.change(box(), { target: { value: "Agreed" } });
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(["x"], "terms.txt", { type: "text/plain" })] },
  });
  await click(chat().getByLabelText("Open in full compose"));

  expect(box().value).toBe("");
  expect(chat().queryByText("terms.txt")).toBeNull();
  expect(editor().value).toBe("<p>Agreed</p>");
  expect(screen.getByText("terms.txt")).toBeTruthy();
  fireEvent.change(editor(), { target: { value: "Agreed, with terms" } });
  await pass(2_000);
  expect([...rows.keys()]).toEqual(["reply:em_1"]);

  // It stays in the full editor: the box says so, and goes there.
  await close();
  expect(box().value).toBe("");
  expect(unsent()).toHaveLength(1);
  await click(unsent()[0]);
  expect(editor().value).toBe("<p>Agreed, with terms</p>");
  expect(screen.getByText("Reply · buyer@example.com")).toBeTruthy();

  await send();
  await pass(0);
  expect(unsent()).toHaveLength(0);
  const undo = vi
    .mocked(showToast)
    .mock.calls.map((call) => call[0] as ToastInit)
    .find((t) => t.action?.label === "Undo");
  act(() => undo!.action!.onClick(() => {}));
  await pass(0);
  await send();
  await pass(31_000);

  expect(sendEmail).not.toHaveBeenCalled();
  expect(replyToEmail).toHaveBeenCalledTimes(1);
  expect(vi.mocked(replyToEmail).mock.calls[0]).toMatchObject([
    "em_1",
    { bodyText: "Agreed, with terms", recipient: "sender" },
  ]);
  expect(rows.size).toBe(0);
  expect(unsent()).toHaveLength(0);
});

it("a reply that may have been sent keeps its key and its warning wherever it opens", async () => {
  vi.mocked(replyToEmail).mockRejectedValue(new Error("network down"));
  render(<Page />);
  await pass(0);
  fireEvent.change(box(), { target: { value: "once only" } });
  await click(chat().getByRole("button", { name: "Send" }));
  await pass(31_000);
  expect(box().value).toBe("once only");
  await click(chat().getByLabelText("Open in full compose"));
  expect(screen.getByText(/This message may have been sent/)).toBeTruthy();
  await send();
  await pass(31_000);

  // Closed: the box has nothing to send, and the way back keeps both.
  await close();
  expect(box().value).toBe("");
  expect(chat().getByText(/may have been sent/)).toBeTruthy();
  await click(unsent()[0]);
  expect(screen.getByText(/This message may have been sent/)).toBeTruthy();
  await send();
  await pass(31_000);
  expect(keys()).toHaveLength(3);
  expect(new Set(keys()).size).toBe(1);
});

it("a saved reply stays reachable when a newer message comes in", async () => {
  table.put({
    contextKey: "reply:em_1",
    bodyHtml: "<p>Agreed</p>",
    bodyText: "Agreed",
    replyToEmailId: "em_1",
  });
  render(<Page newer />);
  await pass(0);
  expect(box().value).toBe("");
  await click(unsent()[0]);
  await pass(0);
  expect(editor().value).toBe("<p>Agreed</p>");
  await send();
  await pass(31_000);
  expect(vi.mocked(replyToEmail).mock.calls[0]).toMatchObject([
    "em_1",
    { bodyText: "Agreed" },
  ]);
  expect(rows.size).toBe(0);
});

it("a reply that moves where another one is saved leaves both", async () => {
  table.put({
    contextKey: "reply:em_1",
    bodyText: "from the assistant",
    replyToEmailId: "em_1",
  });
  render(<Page />);
  await pass(0);
  fireEvent.change(box(), { target: { value: "my own" } });
  await click(chat().getByLabelText("Open in full compose"));
  await pass(2_000);
  await close();
  expect(table.texts()).toEqual(["from the assistant", "my own"]);
  expect(unsent()).toHaveLength(2);
});

/** A message that came back, with newer mail in its conversation by then. */
const toDesk: Email = {
  ...received,
  cc: [{ email: "carol@example.com" }],
  replyRecipients: [{ email: "desk@example.com" }],
};
const fromDan: Email = {
  ...received,
  id: "em_2",
  fromAddress: "dan@example.com",
  subject: "Delivery",
  cc: [{ email: "erin@example.com" }],
};
const line = () => chat().getByTestId("chat-replying-to").textContent;
const sendChat = () => click(chat().getByRole("button", { name: "Send" }));
const undoSend = async () => {
  const undo = vi
    .mocked(showToast)
    .mock.calls.map((call) => call[0] as ToastInit)
    .find((t) => t.action?.label === "Undo");
  act(() => undo!.action!.onClick(() => {}));
  await pass(20);
};
/** What the first attempt asked for, or would have. */
const asWritten = [
  "em_1",
  {
    bodyText: "Agreed",
    recipient: "sender",
    cc: [{ email: "carol@example.com" }],
  },
];

it.each([
  ["Undo", "in the box"],
  ["Undo", "after a reload"],
  ["Undo", "in the full editor"],
  ["a failed send", "in the box"],
  ["a failed send", "after a reload"],
  ["a failed send", "in the full editor"],
])(
  "after %s, a reply still answers its own message %s when newer mail is there",
  async (how, where) => {
    const failed = how === "a failed send";
    if (failed)
      vi.mocked(replyToEmail).mockRejectedValueOnce(new Error("network down"));
    vi.mocked(fetchEmail).mockResolvedValue(toDesk);
    const page = render(<Page emails={[toDesk]} />);
    await pass(0);
    await click(chat().getByRole("checkbox"));
    fireEvent.change(box(), { target: { value: "Agreed" } });
    await sendChat();
    page.rerender(<Page emails={[fromDan, toDesk]} />);
    if (failed) await pass(31_000);
    else await undoSend();
    expect(box().value).toBe("Agreed");
    expect(line()).toBe(
      "Replying to an earlier message from buyer@example.com: Invoice",
    );

    if (where === "after a reload") {
      page.unmount();
      render(<Page emails={[fromDan, toDesk]} />);
      await pass(0);
    }
    if (where === "in the full editor")
      await click(chat().getByLabelText("Open in full compose"));
    if (where === "after a reload" && failed) await click(unsent()[0]);
    await pass(0);
    if (screen.queryByTestId("compose-send-button")) await send();
    else await sendChat();
    await pass(31_000);

    const { calls } = vi.mocked(replyToEmail).mock;
    expect(calls).toHaveLength(failed ? 2 : 1);
    expect(calls.at(-1)).toMatchObject(asWritten);
    if (failed) expect(new Set(keys()).size).toBe(1);

    // The next text is for the newest message.
    expect(line()).toBe("Replying to dan@example.com: Delivery");
  },
);

it.each(["in the box", "in the full editor"])(
  "a returned message that answers none keeps its people and subject %s",
  async (where) => {
    vi.mocked(sendEmail).mockResolvedValue({} as never);
    const quote: Email = {
      ...received,
      id: "em_0",
      type: "sent",
      subject: "Quote",
      followUpRecipients: [
        { email: "bob@example.com" },
        { email: "carol@example.com" },
      ],
    };
    const page = render(<Page emails={[quote]} />);
    await pass(0);
    fireEvent.change(box(), { target: { value: "One more thing" } });
    await sendChat();
    page.rerender(<Page emails={[fromDan, quote]} />);
    await undoSend();
    expect(line()).toBe("Replying to: Quote");
    expect(chat().getByTestId("chat-recipients").textContent).toBe(
      "To: bob@example.com · Cc: carol@example.com",
    );
    if (where === "in the full editor") {
      await click(chat().getByLabelText("Open in full compose"));
      await send();
    } else await sendChat();
    await pass(31_000);
    expect(replyToEmail).not.toHaveBeenCalled();
    expect(vi.mocked(sendEmail).mock.calls[0][0]).toMatchObject({
      to: "bob@example.com",
      cc: [{ email: "carol@example.com" }],
      subject: "Re: Quote",
      bodyText: "One more thing",
    });
  },
);
