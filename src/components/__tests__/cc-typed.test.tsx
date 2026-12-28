import { cloneElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import ReplyComposer from "@/components/ReplyComposer";
import ComposeModal from "@/pages/ComposeModal";
import OutlookComposeForm from "@/themes/outlook/ComposeForm";
import OutlookInlineReply from "@/themes/outlook/InlineReply";
import { InlineComposer } from "@/themes/gmail/InlineComposer";
import {
  fetchDraft,
  replyToEmail,
  saveDraft,
  sendEmail,
  type Draft,
  type Email,
} from "@/lib/api";

/** A CC address counts from its first letter: for sending and for the draft. */
const email: Email = {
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
  cc: [],
  timestamp: 1_790_000_000,
};
vi.mock("@/lib/api", () => ({
  sendEmail: vi.fn(async () => ({})),
  replyToEmail: vi.fn(async () => ({})),
  fetchEmail: vi.fn(async () => email),
  fetchPersonEmails: vi.fn(async () => ({ emails: [] })),
  fetchDraft: vi.fn(async () => null),
  saveDraft: vi.fn(async () => ({})),
  deleteDraft: vi.fn(async () => {}),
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
  useCommonSettings: () => [{ undoSendSeconds: 0 }, () => {}],
}));
vi.mock("@/themes/outlook/sendUndo", () => ({
  useUndoSendSetting: () => [{ undoSendSeconds: 0 }, () => {}],
}));
vi.mock("@/themes/outlook/useConversation", async (original) => ({
  ...(await original<object>()),
  useIdentities: () => ({
    recipients: ["support@acme.dev"],
    senderIdentities: [],
    loaded: true,
  }),
}));
vi.mock("@/components/TiptapEditor", () => ({
  default: ({
    onUpdate,
  }: {
    onUpdate: (html: string, text: string) => void;
  }) => (
    <textarea
      data-testid="editor"
      onChange={(e) => onUpdate(`<p>${e.target.value}</p>`, e.target.value)}
    />
  ),
}));

const none = () => {};
const prefill = { to: "buyer@example.com", subject: "Quote" };
const identities = [{ email: "support@acme.dev", displayName: null }];
const composers: Array<[string, ReactNode]> = [
  [
    "ComposeModal",
    <ComposeModal open prefill={prefill} onClose={none} onReopen={none} />,
  ],
  [
    "Outlook ComposeForm",
    <OutlookComposeForm
      variant="pane"
      prefill={{ ...prefill, cc: [{ email: "first@example.com" }] }}
      onClose={none}
      onReopen={none}
    />,
  ],
  [
    "ReplyComposer",
    <ReplyComposer
      emailId="em_1"
      personName={null}
      personEmail="buyer@example.com"
      recipients={["support@acme.dev"]}
      senderIdentities={identities}
      onClose={none}
      onSent={none}
    />,
  ],
  [
    "Outlook InlineReply",
    <OutlookInlineReply
      email={email}
      mode="reply"
      itemKey="i"
      counterpart="buyer@example.com"
      onClose={none}
      onSent={none}
    />,
  ],
  [
    "Gmail InlineComposer",
    <InlineComposer
      mode="reply"
      target={email}
      party={{ name: null, email: "buyer@example.com" }}
      inboxes={["support@acme.dev"]}
      identities={identities}
      internalDomains={[]}
      subject="Invoice"
      forwardHtml=""
      onModeChange={none}
      onClose={none}
      onSent={none}
      onPopOut={none}
      onReopen={none}
      undoSeconds={0}
    />,
  ],
];

const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));
beforeEach(() => {
  sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(sendEmail).mockClear();
  vi.mocked(replyToEmail).mockClear();
});
afterEach(cleanup);

function typeCc(address: string) {
  const showCc = screen.queryByRole("button", { name: "Cc" });
  if (showCc) fireEvent.click(showCc);
  const input =
    document.querySelector<HTMLInputElement>('[data-testid*="cc"]') ??
    screen.getByPlaceholderText("Add people");
  fireEvent.change(input, { target: { value: address } });
  return input;
}

describe.each(composers)("%s: a CC address being typed", (_, ui) => {
  async function typeAndSend(address: string) {
    render(ui);
    await settle();
    fireEvent.change(screen.getByTestId("editor"), {
      target: { value: "hello" },
    });
    const input = typeCc(address);
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await settle();
  }
  const sent = () => [
    ...vi.mocked(sendEmail).mock.calls.map((call) => call[0]),
    ...vi.mocked(replyToEmail).mock.calls.map((call) => call[1]),
  ];

  it("gets the message", async () => {
    await typeAndSend("Carol <carol@example.com>");
    expect(sent()).toHaveLength(1);
    expect(sent()[0].cc).toContainEqual({
      email: "carol@example.com",
      name: "Carol",
    });
  });

  it("and the message names who pressed Send", async () => {
    await typeAndSend("carol@example.com");
    expect(sent().map((message) => message.author)).toEqual(["u1"]);
  });

  it("that is not finished stops the message and is named", async () => {
    await typeAndSend("carol@");
    expect(sent()).toHaveLength(0);
    expect(
      screen.getByText("This CC address does not look right: carol@"),
    ).toBeTruthy();
  });
});

const replies: Array<[string, ReactNode]> = [
  [
    "ComposeModal with a reply",
    <ComposeModal
      open
      contextKey="reply:em_1"
      prefill={{
        ...prefill,
        replyTo: { emailId: "em_1", recipient: "sender" },
      }}
      onClose={none}
      onReopen={none}
    />,
  ],
  ...composers.slice(2),
];
const gmail = composers.at(-1)![1] as ReactElement<{ mode: string }>;
const typed: Array<[string, ReactNode, () => void, object]> = [
  ...replies.map(([name, ui]): (typeof typed)[number] => [
    `the CC in ${name}`,
    ui,
    () => void typeCc("carol@example.com"),
    { cc: [{ email: "carol@example.com" }] },
  ]),
  [
    "the To of a Gmail forward",
    cloneElement(gmail, { mode: "forward" }),
    () =>
      void fireEvent.change(screen.getByLabelText("To"), {
        target: { value: "carol@example.com" },
      }),
    { to: "carol@example.com" },
  ],
];

it.each(typed)(
  "%s is kept without a text, also when a draft loads late",
  async (_, ui, type, kept) => {
    let load = (_: Draft) => {};
    vi.mocked(fetchDraft).mockReturnValueOnce(
      new Promise((resolve) => (load = resolve)),
    );
    vi.mocked(saveDraft).mockClear();
    const { unmount } = render(ui);
    await settle();
    type();
    load({
      contextKey: "reply:em_1",
      toAddress: "old@example.com",
      cc: [{ email: "old@example.com" }],
      bodyHtml: "<p>old</p>",
    } as Draft);
    await settle();
    unmount();
    await settle();
    expect(vi.mocked(saveDraft).mock.lastCall?.[0]).toMatchObject(kept);
  },
);
