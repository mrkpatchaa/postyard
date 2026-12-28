import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import ReplyComposer from "@/components/ReplyComposer";
import ComposeModal, { type ComposePrefill } from "@/pages/ComposeModal";
import OutlookComposeForm from "@/themes/outlook/ComposeForm";
import OutlookInlineReply from "@/themes/outlook/InlineReply";
import GmailConversation from "@/themes/gmail/Conversation";
import { InlineComposer, type InlineMode } from "@/themes/gmail/InlineComposer";
import {
  replyToEmail,
  sendEmail,
  fetchDraft,
  fetchEmail,
  fetchPersonEmails,
  fetchStats,
  fetchTemplates,
  saveDraft,
  deleteDraft,
  publishDraft,
  type Email,
} from "@/lib/api";
import { showToast, type ToastInit } from "@/lib/toast";
import { draftTable } from "@/test/draft-table";

/**
 * Draft slots and Undo Send in the three layouts (see docs/appearance.md,
 * Undo Send): a composer that is sending doesn't save its message on close
 * and a new composer on the same slot doesn't bring the message back; once
 * sent, the draft is deleted only if no newer draft took the slot; and a
 * Gmail reply sends only the Cc it shows.
 */
const settings = vi.hoisted(() => ({ seconds: 30 }));

vi.mock("@/lib/api", () => ({
  replyToEmail: vi.fn(),
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(),
  fetchEmail: vi.fn(),
  fetchPersonEmails: vi.fn(),
  fetchStats: vi.fn(),
  fetchTemplates: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
  publishDraft: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/default-layout-settings", () => ({
  useKeyHint: () => (key: string) => key,
  useCommonSettings: () => [
    { undoSendSeconds: settings.seconds, hideSignatures: false },
    () => {},
  ],
}));
vi.mock("@/themes/gmail/state", async (original) => ({
  ...(await original<object>()),
  useCommonSettings: () => [{ undoSendSeconds: settings.seconds }, () => {}],
}));
vi.mock("@/themes/outlook/sendUndo", () => ({
  useUndoSendSetting: () => [{ undoSendSeconds: 0.05 }, () => {}],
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

const mSend = vi.mocked(sendEmail);
const mReply = vi.mocked(replyToEmail);
const mToast = vi.mocked(showToast);

const table = draftTable();
const { rows, put: putDraft } = table;

const original: Email = {
  id: "em_1",
  type: "received",
  personId: null,
  recipient: "support@acme.dev",
  fromAddress: "buyer@example.com",
  toAddress: "support@acme.dev",
  subject: "Invoice",
  bodyHtml: "<p>hi</p>",
  bodyText: "hi",
  isRead: 1,
  cc: [{ email: "carol@example.com", name: "Carol" }],
  timestamp: Date.now(),
};

beforeEach(() => {
  rows.clear();
  sessionStorage.clear();
  settings.seconds = 30;
  Element.prototype.scrollIntoView = vi.fn();
  mToast.mockReset();
  mSend.mockReset().mockResolvedValue({} as never);
  mReply.mockReset().mockResolvedValue({} as never);
  vi.mocked(fetchEmail).mockReset().mockResolvedValue(original);
  vi.mocked(fetchTemplates).mockReset().mockResolvedValue([]);
  vi.mocked(fetchStats)
    .mockReset()
    .mockResolvedValue({
      recipients: ["support@acme.dev"],
      senderIdentities: [],
    } as never);
  vi.mocked(fetchDraft).mockReset().mockImplementation(table.fetchDraft);
  vi.mocked(saveDraft).mockReset().mockImplementation(table.saveDraft);
  vi.mocked(deleteDraft).mockReset().mockImplementation(table.deleteDraft);
  vi.mocked(publishDraft)
    .mockReset()
    .mockResolvedValue({ status: "published" } as never);
});

afterEach(cleanup);

function pressUndo() {
  const t = mToast.mock.calls
    .map((c) => c[0] as ToastInit)
    .find((x) => x.action?.label === "Undo");
  expect(t).toBeTruthy();
  act(() => t!.action!.onClick(() => {}));
}

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

// ── Default layout: ComposeModal ────────────────────────────────────────

describe("ComposeModal: a new message during the undo window", () => {
  it("starts empty, the closing window saves nothing, and Undo brings the message back", async () => {
    putDraft({
      contextKey: "compose",
      fromAddress: "support@acme.dev",
      to: "buyer@example.com",
      subject: "Quote",
      bodyHtml: "<p>Here it is</p>",
      bodyText: "Here it is",
    });
    let openNew = () => {};
    function Host() {
      const [state, setState] = useState<{
        open: boolean;
        prefill: ComposePrefill | null;
      }>({ open: true, prefill: null });
      openNew = () => setState({ open: true, prefill: null });
      return (
        <ComposeModal
          open={state.open}
          prefill={state.prefill}
          onClose={() => setState((s) => ({ ...s, open: false }))}
          onReopen={(prefill) => setState({ open: true, prefill })}
        />
      );
    }
    render(<Host />);
    const to = () => document.getElementById("compose-to") as HTMLInputElement;
    await waitFor(() => expect(to().value).toBe("buyer@example.com"));
    const button = screen.getByTestId("compose-send-button");
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    vi.mocked(saveDraft).mockClear();
    fireEvent.click(button);
    expect(screen.queryByTestId("compose-send-button")).toBeNull();

    act(() => openNew());
    await wait(50);
    expect(to().value).toBe("");
    expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
      "",
    );
    expect(vi.mocked(saveDraft)).not.toHaveBeenCalled();

    pressUndo();
    await waitFor(() => expect(to().value).toBe("buyer@example.com"));
    expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
      "<p>Here it is</p>",
    );
    expect(mSend).not.toHaveBeenCalled();
  });
});

// ── Outlook layout ──────────────────────────────────────────────────────

describe("Outlook layout: the draft after a send", () => {
  function NewMailHost() {
    const [open, setOpen] = useState(true);
    if (!open) return null;
    return (
      <OutlookComposeForm
        variant="pane"
        prefill={null}
        onClose={() => setOpen(false)}
        onReopen={() => setOpen(true)}
      />
    );
  }

  function seedNewMail() {
    putDraft({
      contextKey: "compose",
      fromAddress: "support@acme.dev",
      to: "buyer@example.com",
      subject: "Quote",
      bodyHtml: "<p>Here it is</p>",
    });
  }

  it("a new message keeps a newer draft another composer saved meanwhile", async () => {
    seedNewMail();
    render(<NewMailHost />);
    await waitFor(() =>
      expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
        "<p>Here it is</p>",
      ),
    );
    await wait(20);
    fireEvent.click(screen.getByTestId("ol-compose-send"));
    await wait(20);
    // Another composer saves a new draft on the slot during the window.
    putDraft({ contextKey: "compose", to: "x@example.com", subject: "New" });
    await wait(1700);
    expect(mSend).toHaveBeenCalledTimes(1);
    expect(rows.get("compose")?.subject).toBe("New");
  });

  it("a new message removes its own draft once sent", async () => {
    seedNewMail();
    render(<NewMailHost />);
    await waitFor(() =>
      expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
        "<p>Here it is</p>",
      ),
    );
    await wait(20);
    fireEvent.click(screen.getByTestId("ol-compose-send"));
    await wait(1700);
    expect(mSend).toHaveBeenCalledTimes(1);
    expect(rows.has("compose")).toBe(false);
  });

  it("a reply keeps a newer draft saved on its slot meanwhile", async () => {
    putDraft({ contextKey: "reply:em_1", bodyHtml: "<p>Thanks</p>" });
    function Host() {
      const [open, setOpen] = useState(true);
      if (!open) return null;
      return (
        <OutlookInlineReply
          email={original}
          mode="reply"
          itemKey="item_1"
          counterpart="buyer@example.com"
          onClose={() => setOpen(false)}
          onSent={() => {}}
        />
      );
    }
    render(<Host />);
    await waitFor(() =>
      expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
        "<p>Thanks</p>",
      ),
    );
    fireEvent.click(screen.getByTestId("ol-reply-send"));
    await wait(20);
    putDraft({ contextKey: "reply:em_1", bodyHtml: "<p>One more thing</p>" });
    await wait(1700);
    expect(mReply).toHaveBeenCalledTimes(1);
    expect(rows.get("reply:em_1")?.bodyHtml).toBe("<p>One more thing</p>");
  });
});

// ── Gmail layout ────────────────────────────────────────────────────────

function GmailHost({ initialMode }: { initialMode: InlineMode }) {
  const [open, setOpen] = useState(true);
  const [mode, setMode] = useState<InlineMode>(initialMode);
  if (!open) return null;
  return (
    <InlineComposer
      mode={mode}
      target={original}
      party={{ name: "Buyer", email: "buyer@example.com" }}
      inboxes={["support@acme.dev"]}
      identities={[{ email: "support@acme.dev", displayName: null }]}
      internalDomains={["acme.dev"]}
      subject="Invoice"
      forwardHtml="<p>forwarded</p>"
      onModeChange={setMode}
      onClose={() => setOpen(false)}
      onSent={() => {}}
      onPopOut={() => {}}
      onReopen={() => setOpen(true)}
      undoSeconds={0.05}
    />
  );
}

async function typeGmail(text: string) {
  fireEvent.change(await screen.findByTestId("editor"), {
    target: { value: text },
  });
}

describe("Gmail layout", () => {
  it("a reply keeps a newer draft saved on its slot meanwhile", async () => {
    render(<GmailHost initialMode="reply" />);
    await typeGmail("Thanks");
    fireEvent.click(screen.getByTestId("gmail-inline-send"));
    await wait(10);
    putDraft({ contextKey: "reply:em_1", bodyHtml: "<p>One more thing</p>" });
    await wait(300);
    expect(mReply).toHaveBeenCalledTimes(1);
    expect(rows.get("reply:em_1")?.bodyHtml).toBe("<p>One more thing</p>");
  });

  it("Reply all → Reply sends no hidden Cc", async () => {
    render(<GmailHost initialMode="replyAll" />);
    expect(screen.getByText("Carol")).toBeTruthy();
    fireEvent.change(screen.getByTestId("gmail-inline-mode"), {
      target: { value: "reply" },
    });
    await typeGmail("Thanks");
    fireEvent.click(screen.getByTestId("gmail-inline-send"));
    await wait(150);
    expect(mReply).toHaveBeenCalledTimes(1);
    expect(mReply.mock.calls[0]![1]).not.toHaveProperty("cc");
  });

  it("Reply → Reply all brings the reply-all Cc back", async () => {
    render(<GmailHost initialMode="replyAll" />);
    const mode = screen.getByTestId("gmail-inline-mode");
    fireEvent.change(mode, { target: { value: "reply" } });
    fireEvent.change(mode, { target: { value: "replyAll" } });
    expect(screen.getByText("Carol")).toBeTruthy();
    await typeGmail("Thanks all");
    fireEvent.click(screen.getByTestId("gmail-inline-send"));
    await wait(150);
    expect(mReply.mock.calls[0]![1]).toMatchObject({
      cc: [{ email: "carol@example.com", name: "Carol" }],
    });
  });
});

/** A conversation, and the full window that it opens. */
function ForwardHost() {
  const [full, setFull] = useState<{
    prefill?: ComposePrefill;
    contextKey?: string;
  } | null>(null);
  return (
    <>
      <GmailConversation
        item={
          {
            type: "person",
            id: "p1",
            email: "buyer@example.com",
            name: "Buyer",
            unreadCount: 0,
            latestSubject: "Invoice",
          } as never
        }
        stats={
          {
            recipients: ["support@acme.dev"],
            senderIdentities: [
              { email: "support@acme.dev", displayName: null },
            ],
          } as never
        }
        act={{ markShown: () => {}, markRead: () => {} } as never}
        onBack={() => {}}
        onChanged={() => {}}
        onMarkedUnread={() => {}}
        onCompose={(prefill, contextKey) => setFull({ prefill, contextKey })}
        mobile={false}
      />
      <ComposeModal
        open={!!full}
        prefill={full?.prefill}
        contextKey={full?.contextKey}
        onClose={() => setFull(null)}
        onReopen={(prefill, contextKey) => setFull({ prefill, contextKey })}
      />
    </>
  );
}

async function openForward() {
  vi.mocked(fetchPersonEmails).mockResolvedValue({
    emails: [original],
    inboxes: [],
    nextCursor: null,
  } as never);
  render(
    <MemoryRouter>
      <ForwardHost />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Forward" }));
}

async function popOut() {
  fireEvent.click(await screen.findByTestId("gmail-inline-popout"));
  await waitFor(() =>
    expect(document.getElementById("compose-to")).toBeTruthy(),
  );
}

it("Gmail layout: a forward goes on in the full window with its one draft", async () => {
  await openForward();
  await typeGmail("See below");
  await wait(1600);
  expect(rows.size).toBe(1);

  await popOut();
  await typeGmail("See below, please");
  await wait(1700);
  expect(table.texts()).toEqual(["See below, please"]);
});

it.each([
  ["got no answer", new Error("network down")],
  ["was refused", Object.assign(new Error("Not allowed"), { status: 403 })],
])(
  "Gmail layout: a forward that %s is sent again in the full window to nobody twice",
  async (_, failure) => {
    settings.seconds = 0.05;
    mSend.mockResolvedValueOnce({} as never).mockRejectedValueOnce(failure);
    await openForward();
    fireEvent.change(await screen.findByLabelText("To"), {
      target: { value: "a@example.com, b@example.com" },
    });
    fireEvent.click(screen.getByTestId("gmail-inline-send"));
    await wait(200);
    expect(mSend).toHaveBeenCalledTimes(2);

    // The full window loses the answer too, and comes back.
    mSend.mockRejectedValueOnce(new Error("network down"));
    await popOut();
    for (const attempts of [3, 4]) {
      fireEvent.click(await screen.findByTestId("compose-send-button"));
      await wait(200);
      expect(mSend).toHaveBeenCalledTimes(attempts);
    }
    const requests = mSend.mock.calls.map(([mail]) => mail);
    expect(requests.map((mail) => mail.to)).toEqual([
      "a@example.com",
      "b@example.com",
      "b@example.com",
      "b@example.com",
    ]);
    const [first, ...retries] = requests.slice(1);
    expect(first.idempotencyKey).toBeTruthy();
    for (const { draft: _draft, ...retry } of retries) {
      const { draft: _first, ...same } = first;
      expect(retry).toEqual(same);
    }
  },
);

const none = () => {};
const identities = [{ email: "support@acme.dev", displayName: null }];
const repliesToAll: Array<[string, () => ReactNode]> = [
  [
    "ReplyComposer",
    () => (
      <ReplyComposer
        emailId="em_1"
        personName={null}
        personEmail="buyer@example.com"
        recipients={["support@acme.dev"]}
        senderIdentities={identities}
        onClose={none}
        onSent={none}
      />
    ),
  ],
  [
    "Outlook InlineReply",
    () => (
      <OutlookInlineReply
        email={original}
        mode="replyAll"
        itemKey="i"
        counterpart="buyer@example.com"
        onClose={none}
        onSent={none}
      />
    ),
  ],
  ["Gmail InlineComposer", () => <GmailHost initialMode="replyAll" />],
  [
    "ComposeModal",
    () => (
      <ComposeModal
        open
        contextKey="reply:em_1"
        prefill={{
          from: "support@acme.dev",
          to: "buyer@example.com",
          cc: original.cc,
          subject: "Re: Invoice",
          replyTo: { emailId: "em_1", recipient: "sender" },
        }}
        onClose={none}
        onReopen={none}
      />
    ),
  ],
];

it.each(repliesToAll)(
  "%s: a reply that everyone in Cc was removed from comes back without them",
  async (_, ui) => {
    const first = render(ui());
    await screen.findByText("Carol");
    await typeGmail("Just for you");
    fireEvent.click(
      screen.getByRole("button", { name: "Remove carol@example.com" }),
    );
    await wait(10);
    first.unmount();
    await waitFor(() => expect(table.texts()).toEqual(["Just for you"]));

    // On another device: only the server has it.
    sessionStorage.clear();
    render(ui());
    await waitFor(() =>
      expect(screen.getByTestId("editor")).toHaveProperty(
        "value",
        "<p>Just for you</p>",
      ),
    );
    await wait(10);
    expect(screen.queryByText("Carol")).toBeNull();
  },
);

it("a reply that the assistant drafted opens with the Cc of its message", async () => {
  putDraft({ contextKey: "reply:em_1", bodyHtml: "<p>Drafted</p>" });
  render(<GmailHost initialMode="replyAll" />);
  await waitFor(() =>
    expect(screen.getByTestId("editor")).toHaveProperty(
      "value",
      "<p>Drafted</p>",
    ),
  );
  expect(screen.getByText("Carol")).toBeTruthy();
});
