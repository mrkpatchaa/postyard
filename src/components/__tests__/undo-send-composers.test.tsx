import { useState, type ComponentProps } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import ReplyComposer from "@/components/ReplyComposer";
import ChatQuickReply from "@/components/ChatQuickReply";
import ComposeModal, { type ComposePrefill } from "@/pages/ComposeModal";
import { InlineComposer } from "@/themes/gmail/InlineComposer";
import {
  replyToEmail,
  sendEmail,
  fetchEmail,
  fetchTemplates,
  fetchPersonEmails,
  fetchDraft,
  saveDraft,
  deleteDraft,
  type Email,
} from "@/lib/api";
import { copyOwner, dropAllCopies, keepCopy, readCopy } from "@/lib/draft-copy";
import { showToast, type ToastInit } from "@/lib/toast";
import { tabDrafts } from "@/lib/unsent-drafts";
import { takeFiles } from "@/lib/unsent-text";

/**
 * Undo Send in the shared composers: Send hides the composer at once and
 * holds the message; Undo brings the composer back with what was written,
 * and nothing is sent.
 */
vi.mock("@/lib/api", () => ({
  replyToEmail: vi.fn(),
  sendEmail: vi.fn(),
  fetchEmail: vi.fn(),
  fetchTemplates: vi.fn(),
  fetchPersonEmails: vi.fn(),
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
  publishDraft: vi.fn(async () => ({ status: "published" })),
  fetchGroupedPeople: vi.fn(async () => ({ data: [] })),
  fetchStats: vi.fn(async () => ({
    recipients: ["support@acme.dev"],
    senderIdentities: [],
  })),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [
    { undoSendSeconds: 30, hideSignatures: false },
    () => {},
  ],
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

const mReply = vi.mocked(replyToEmail);
const mToast = vi.mocked(showToast);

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
  cc: [],
  timestamp: Date.now(),
};

beforeEach(() => {
  // As a sign-out does: what earlier tests left in memory goes too.
  dropAllCopies();
  sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  mReply.mockReset().mockResolvedValue({} as never);
  mToast.mockReset();
  vi.mocked(fetchEmail).mockReset().mockResolvedValue(original);
  vi.mocked(fetchTemplates).mockReset().mockResolvedValue([]);
  vi.mocked(fetchPersonEmails)
    .mockReset()
    .mockResolvedValue({ emails: [], inboxes: [], nextCursor: null });
  vi.mocked(fetchDraft).mockReset().mockResolvedValue(null);
  vi.mocked(saveDraft)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(deleteDraft).mockReset().mockResolvedValue(true);
});

function pressUndo() {
  const t = mToast.mock.calls
    .map((c) => c[0] as ToastInit)
    .find((x) => x.action?.label === "Undo");
  expect(t).toBeTruthy();
  act(() => t!.action!.onClick(() => {}));
}

describe("ReplyComposer with Undo Send", () => {
  it("hides on Send, and Undo brings it back with the reply", async () => {
    const onClose = vi.fn();
    render(
      <ReplyComposer
        emailId="em_1"
        personName="Buyer"
        personEmail="buyer@example.com"
        recipients={["support@acme.dev"]}
        senderIdentities={[
          { email: "support@acme.dev", displayName: null, signatureHtml: null },
        ]}
        onClose={onClose}
        onSent={() => {}}
      />,
    );
    fireEvent.change(await screen.findByTestId("editor"), {
      target: { value: "Thanks, on its way" },
    });
    fireEvent.click(screen.getByTestId("reply-send-button"));

    expect(screen.queryByTestId("reply-composer")).toBeNull();
    expect(mReply).not.toHaveBeenCalled();

    pressUndo();
    const editor = (await screen.findByTestId("editor")) as HTMLTextAreaElement;
    expect(editor.value).toBe("<p>Thanks, on its way</p>");
    expect(mReply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("ChatQuickReply with Undo Send", () => {
  it("clears the box on Send, and Undo puts the text back", async () => {
    render(
      <ChatQuickReply
        inboxAddress="support@acme.dev"
        latestReceivedEmailId="em_1"
        personEmail="buyer@example.com"
        onSent={() => {}}
      />,
    );
    const box = (await screen.findByPlaceholderText(
      /type a reply/i,
    )) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "see you then" } });
    fireEvent.click(screen.getByRole("button", { name: /^send$/i }));
    expect(box.value).toBe("");

    pressUndo();
    expect(box.value).toBe("see you then");
    expect(mReply).not.toHaveBeenCalled();
    // The saved draft is kept: only a real send removes it.
    expect(vi.mocked(deleteDraft)).not.toHaveBeenCalled();
  });
});

describe("ChatQuickReply: a send that fails after the conversation closed", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function renderBox(latestReceivedEmailId: string | null) {
    return render(
      <ChatQuickReply
        inboxAddress="support@acme.dev"
        latestReceivedEmailId={latestReceivedEmailId}
        personEmail="buyer@example.com"
        onSent={() => {}}
      />,
    );
  }

  async function writeAndSend(text: string, file: File) {
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: text } });
    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.click(screen.getByRole("button", { name: /^send$/i }));
  }

  it("keeps the reply and its attachments as a draft and says so", async () => {
    vi.useFakeTimers();
    mReply.mockRejectedValueOnce(new Error("network down"));
    const file = new File(["x"], "invoice.pdf", { type: "application/pdf" });
    const first = renderBox("em_1");
    await writeAndSend("see you then", file);
    first.unmount();

    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(mReply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveDraft)).toHaveBeenCalledWith(
      expect.objectContaining({
        contextKey: expect.stringMatching(/^draft:/),
        to: "buyer@example.com",
        bodyText: "see you then",
        replyToEmailId: "em_1",
      }),
    );
    expect(mToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Your unsent text is in Drafts." }),
    );
    // Its files wait for the composer that opens it.
    const { contextKey } = vi.mocked(saveDraft).mock.calls[0][0];
    expect(takeFiles(contextKey)).toEqual([file]);
    expect(takeFiles(contextKey)).toEqual([]);
  });

  it("keeps a new message (no reply target) as a draft, with its recipient", async () => {
    vi.useFakeTimers();
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error("network down"));
    vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
    const file = new File(["x"], "plan.txt", { type: "text/plain" });
    const first = renderBox(null);
    await writeAndSend("hello there", file);
    first.unmount();

    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
    expect(tabDrafts(copyOwner("u1"))).toEqual([
      expect.objectContaining({
        toAddress: "buyer@example.com",
        replyToEmailId: null,
        maybeSent: true,
        tabOnly: true,
      }),
    ]);
    expect(mToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Your unsent text is in Drafts, in this browser tab only.",
      }),
    );
  });

  // Going from one person to another in the same inbox renders the box for the
  // new person once, before their messages load and it is mounted again.
  it("keeps the attachments when the box is mounted twice on the way back", () => {
    const boxFor = (personEmail: string, latestReceivedEmailId: string) => (
      <ChatQuickReply
        inboxAddress="support@acme.dev"
        latestReceivedEmailId={latestReceivedEmailId}
        personEmail={personEmail}
        onSent={() => {}}
      />
    );
    const first = render(boxFor("buyer@example.com", "em_1"));
    const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: "the plan is attached" } });
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(["x"], "plan.txt", { type: "text/plain" })] },
    });
    first.unmount();

    const other = render(boxFor("someone@example.com", "em_2"));
    other.rerender(boxFor("buyer@example.com", "em_2"));
    other.unmount();
    render(boxFor("buyer@example.com", "em_1"));
    expect(box().value).toBe("the plan is attached");
    expect(screen.getByText("plan.txt")).toBeTruthy();
  });
});

describe("Gmail reply box: a send that fails with no connection", () => {
  it("opens again with the text, though no draft could be saved or read", async () => {
    vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
    vi.mocked(fetchDraft).mockRejectedValue(new Error("offline"));
    mReply.mockRejectedValue(new Error("offline"));
    type Initial = ComponentProps<typeof InlineComposer>["initial"];
    function Host() {
      const [box, setBox] = useState<{ initial?: Initial } | null>({});
      if (!box) return <p>closed</p>;
      return (
        <InlineComposer
          mode="reply"
          target={original}
          party={{ name: "Buyer", email: "buyer@example.com" }}
          inboxes={["support@acme.dev"]}
          identities={[{ email: "support@acme.dev", displayName: null }]}
          internalDomains={["acme.dev"]}
          subject="Invoice"
          forwardHtml=""
          initial={box.initial}
          onModeChange={() => {}}
          onClose={() => setBox(null)}
          onSent={() => {}}
          onPopOut={() => {}}
          onReopen={(initial) => setBox({ initial })}
          undoSeconds={30}
        />
      );
    }
    vi.useFakeTimers();
    try {
      render(<Host />);
      fireEvent.change(screen.getByTestId("editor"), {
        target: { value: "Typed on the train" },
      });
      fireEvent.click(screen.getByTestId("gmail-inline-send"));
      expect(screen.getByText("closed")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(mReply).toHaveBeenCalledTimes(1);
      expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
        "<p>Typed on the train</p>",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ComposeModal: a send that fails while the next message is written", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives back both messages, and calls only the sent one maybe sent", async () => {
    // They have no subject, and that is meant.
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.useFakeTimers();
    let fail = (_: Error) => {};
    vi.mocked(sendEmail)
      .mockReset()
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockResolvedValue({} as never);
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
          onClose={() => setState({ open: false, prefill: null })}
          onReopen={(prefill) => setState({ open: true, prefill })}
        />
      );
    }
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const editor = () => screen.getByTestId("editor") as HTMLTextAreaElement;
    const write = (value: string) =>
      fireEvent.change(editor(), { target: { value } });
    const send = () =>
      fireEvent.click(screen.getByTestId("compose-send-button"));

    render(<Host />);
    await pass(0);
    fireEvent.change(document.getElementById("compose-to")!, {
      target: { value: "buyer@example.com" },
    });
    write("first");
    send();
    await pass(30_000);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);

    act(() => openNew());
    await pass(0);
    write("second");
    await pass(2_000);
    // Typed since the last autosave.
    write("second, to its last word");
    await pass(200);
    await act(async () => fail(new Error("network down")));
    await pass(2_000);
    expect(editor().value).toBe("<p>first</p>");
    send();
    await pass(31_000);
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(2);

    // The second one is a draft of its own.
    expect(vi.mocked(saveDraft)).toHaveBeenCalledWith(
      expect.objectContaining({
        contextKey: expect.stringMatching(/^draft:/),
        bodyText: "second, to its last word",
      }),
    );
    act(() => openNew());
    await pass(0);
    expect(editor().value).toBe("");
    expect(screen.queryByText(/may have been sent/)).toBeNull();
  });
});

describe("ComposeModal: opening another draft while one is open", () => {
  it("shows the text kept for that draft, and keeps the first one's own", async () => {
    // The server never confirms a save, so both texts live in the tab only.
    vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
    const owner = copyOwner("u1");
    const text = (to: string, body: string) => ({
      fromAddress: "support@acme.dev",
      to,
      cc: [],
      subject: "",
      bodyHtml: `<p>${body}</p>`,
      bodyText: body,
    });
    keepCopy(owner, "compose:b", text("b@example.com", "Second"));
    const modal = (contextKey: string) => (
      <ComposeModal
        open
        prefill={null}
        contextKey={contextKey}
        onClose={() => {}}
      />
    );
    const { rerender } = render(modal("compose:a"));
    const to = () => document.getElementById("compose-to") as HTMLInputElement;
    const editor = () => screen.getByTestId("editor") as HTMLTextAreaElement;
    fireEvent.change(await screen.findByTestId("editor"), {
      target: { value: "First" },
    });

    await act(async () => rerender(modal("compose:b")));
    expect(to().value).toBe("b@example.com");
    expect(editor().value).toBe("<p>Second</p>");
    expect(readCopy(owner, "compose:a")?.values.bodyText).toBe("First");
    expect(readCopy(owner, "compose:b")?.values.bodyText).toBe("Second");

    await act(async () => rerender(modal("compose:a")));
    expect(to().value).toBe("");
    expect(editor().value).toBe("<p>First</p>");
    expect(readCopy(owner, "compose:b")?.values.bodyText).toBe("Second");
  });
});
