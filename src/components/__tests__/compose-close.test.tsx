import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import ComposeModal, { type ComposePrefill } from "@/pages/ComposeModal";
import OutlookComposeForm from "@/themes/outlook/ComposeForm";
import {
  fetchDraft,
  deleteDraft,
  saveDraft,
  sendEmail,
  type Draft,
  type DraftInput,
} from "@/lib/api";
import { showToast, type ToastInit } from "@/lib/toast";

/**
 * Closing a new message (docs/sending.md): its text is there when the window
 * opens again, and it is called saved only once the server has all of it.
 */
vi.mock("@/lib/api", () => ({
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(() => Promise.resolve()),
  publishDraft: vi.fn(() => Promise.resolve()),
  fetchStats: vi.fn(async () => ({
    recipients: ["support@acme.dev"],
    senderIdentities: [],
  })),
  fetchTemplates: vi.fn(() => Promise.resolve([])),
  fetchGroupedPeople: vi.fn(() => Promise.resolve({ data: [] })),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [{ undoSendSeconds: 30 }, () => {}],
}));
vi.mock("@/themes/outlook/sendUndo", () => ({
  useUndoSendSetting: () => [{ undoSendSeconds: 30 }, () => {}],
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

let onServer: Draft | null;
const store = (input: DraftInput) => {
  onServer = {
    id: "d",
    contextKey: input.contextKey,
    fromAddress: input.fromAddress ?? null,
    toAddress: input.to ?? null,
    cc: input.cc ?? null,
    subject: input.subject ?? null,
    bodyHtml: input.bodyHtml ?? null,
    bodyText: input.bodyText ?? null,
    replyToEmailId: null,
    updatedAt: (onServer?.updatedAt ?? 0) + 1,
  };
  return onServer;
};

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  onServer = null;
  vi.stubGlobal("confirm", () => true);
  vi.mocked(showToast).mockReset();
  vi.mocked(sendEmail).mockReset();
  vi.mocked(fetchDraft)
    .mockReset()
    .mockImplementation(async () => onServer);
  vi.mocked(deleteDraft)
    .mockReset()
    .mockImplementation(async () => {
      onServer = null;
      return true;
    });
  vi.mocked(saveDraft)
    .mockReset()
    .mockImplementation(async (input) => store(input));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type State = { open: boolean; prefill: ComposePrefill | null };
let openNew: () => void;
function useWindow() {
  const [state, setState] = useState<State>({ open: true, prefill: null });
  openNew = () => setState({ open: true, prefill: null });
  return {
    ...state,
    onClose: () => setState({ open: false, prefill: null }),
    onReopen: (prefill: ComposePrefill) => setState({ open: true, prefill }),
  };
}
function Modal() {
  return <ComposeModal {...useWindow()} />;
}
function Outlook() {
  const { open, ...props } = useWindow();
  return open ? <OutlookComposeForm variant="pane" {...props} /> : null;
}

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const press = async (button: HTMLElement) => {
  fireEvent.click(button);
  await pass(0);
};
const toasts = () =>
  vi.mocked(showToast).mock.calls.map((call) => call[0] as ToastInit);
const saidSaved = () => toasts().some((t) => t.message === "Draft saved.");

describe.each([
  {
    name: "ComposeModal",
    Ui: Modal,
    toId: "compose-to",
    sendId: "compose-send-button",
    closeLabel: "Close and keep draft",
    discardLabel: "Discard draft",
  },
  {
    name: "Outlook ComposeForm",
    Ui: Outlook,
    toId: "ol-compose-to",
    sendId: "ol-compose-send",
    closeLabel: "Close",
    discardLabel: "Discard",
  },
])("$name: Close", ({ name, Ui, toId, sendId, closeLabel, discardLabel }) => {
  const to = () => document.getElementById(toId) as HTMLInputElement;
  const subject = () => screen.getByLabelText("Subject") as HTMLInputElement;
  const editor = () => screen.getByTestId("editor") as HTMLTextAreaElement;
  const write = (value: string) =>
    fireEvent.change(editor(), { target: { value } });
  const close = () => press(screen.getByLabelText(closeLabel));
  const reopen = async () => {
    act(() => openNew());
    await pass(0);
  };

  it("during a save, the draft counts as saved once the last words are in", async () => {
    const answers: Array<() => void> = [];
    vi.mocked(saveDraft).mockImplementation(
      (input) => new Promise((r) => answers.push(() => r(store(input)))),
    );
    render(<Ui />);
    await pass(0);
    write("half");
    await pass(1_500);
    write("half and the rest");
    await close();
    answers[0]();
    await pass(0);
    expect(onServer?.bodyText).toBe("half");
    expect(saidSaved()).toBe(false);

    answers[1]();
    await pass(0);
    expect(onServer?.bodyText).toBe("half and the rest");
    expect(saidSaved()).toBe(true);
  });

  // The same store brings it back in Outlook (use-draft-autosave.test.tsx).
  if (name === "ComposeModal")
    it("without a connection, the text comes back and is not called saved", async () => {
      vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
      render(<Ui />);
      await pass(0);
      write("to the last word");
      await close();
      await pass(2_000);
      expect(saidSaved()).toBe(false);

      await reopen();
      expect(editor().value).toBe("<p>to the last word</p>");
    });

  it("says when only this tab has the text", async () => {
    vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
    render(<Ui />);
    await pass(0);
    write("on the train");
    await close();
    expect(screen.queryByTestId("editor")).toBeNull();
    expect(toasts().map((t) => t.message)).toEqual([
      "The draft could not be saved: its text is in this browser tab only.",
    ]);
  });

  it("stays open with a text that could be kept nowhere", async () => {
    vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
    const full = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
    try {
      render(<Ui />);
      await pass(0);
      write("nowhere to go");
      await close();
      expect(editor().value).toBe("<p>nowhere to go</p>");
      expect(screen.getByRole("alert").textContent).toBe(
        "This text could not be saved. Keep this window open, or copy the text.",
      );
      // The server alone is enough.
      vi.mocked(saveDraft).mockImplementation(async (input) => store(input));
      await close();
      expect(screen.queryByTestId("editor")).toBeNull();
      expect(onServer?.bodyText).toBe("nowhere to go");
      expect(saidSaved()).toBe(true);
    } finally {
      full.mockRestore();
    }
  });

  it("keeps a message with only a CC, also half typed, and asks before Discard", async () => {
    const cc = () =>
      document.querySelector<HTMLInputElement>('[data-testid*="cc"]')!;
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<Ui />);
    await pass(0);
    const showCc = screen.queryByRole("button", { name: "Cc" });
    if (showCc) fireEvent.click(showCc);
    fireEvent.change(cc(), { target: { value: "carol@example.com" } });
    fireEvent.keyDown(cc(), { key: "Enter" });
    fireEvent.change(cc(), { target: { value: "dan@exam" } });
    await close();
    expect(saidSaved()).toBe(true);
    await reopen();
    expect(screen.getByTitle("carol@example.com")).toBeTruthy();
    expect(cc().value).toBe("dan@exam");

    await press(screen.getByRole("button", { name: discardLabel }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onServer).toBeNull();
  });

  it("Discard waits for the server, and can be tried again", async () => {
    render(<Ui />);
    await pass(0);
    write("not needed");
    await pass(2_000);
    vi.mocked(deleteDraft).mockRejectedValueOnce(new Error("offline"));
    const discard = () =>
      press(screen.getByRole("button", { name: discardLabel }));
    await discard();
    expect(editor().value).toBe("<p>not needed</p>");
    expect(screen.getByRole("alert").textContent).toBe(
      "Couldn't discard this draft. Try again.",
    );
    await discard();
    expect(screen.queryByTestId("editor")).toBeNull();
    expect(onServer).toBeNull();
  });

  const MAYBE_SENT =
    "This message may have been sent. Check Sent before you send it again.";
  it.each([
    ["no answer", new Error("network down"), true],
    ["a refusal", Object.assign(new Error("No."), { status: 422 }), false],
  ])(
    "after %s to a send, closing keeps the key and the warning only when it may have gone out",
    async (_, error, maybeSent) => {
      vi.mocked(sendEmail).mockRejectedValue(error);
      render(<Ui />);
      await pass(0);
      fireEvent.change(to(), { target: { value: "buyer@example.com" } });
      write("once only");
      await press(screen.getByTestId(sendId));
      await pass(31_000);
      expect(editor().value).toBe("<p>once only</p>");
      await close();
      await reopen();
      expect(editor().value).toBe("<p>once only</p>");
      expect(!!screen.queryByText(MAYBE_SENT)).toBe(maybeSent);
      await press(screen.getByTestId(sendId));
      await pass(31_000);
      const [first, second] = vi
        .mocked(sendEmail)
        .mock.calls.map((call) => call[0].idempotencyKey);
      expect(second).toBeTruthy();
      expect(second === first).toBe(maybeSent);
    },
  );

  it("after Undo, a message sent without a subject is a draft again", async () => {
    render(<Ui />);
    await pass(0);
    fireEvent.change(to(), { target: { value: "buyer@example.com" } });
    write("no subject, on purpose");
    await press(screen.getByTestId(sendId));
    expect(screen.queryByTestId("editor")).toBeNull();
    const undo = toasts().find((t) => t.action?.label === "Undo");
    act(() => undo!.action!.onClick(() => {}));
    await pass(0);

    const shown = () => [to().value, subject().value, editor().value];
    const written = ["buyer@example.com", "", "<p>no subject, on purpose</p>"];
    expect(shown()).toEqual(written);
    await close();
    expect(onServer?.bodyText).toBe("no subject, on purpose");
    await reopen();
    expect(shown()).toEqual(written);
    await pass(31_000);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("Outlook ComposeForm on a phone", () => {
  function Phone() {
    const { open, ...props } = useWindow();
    return open ? <OutlookComposeForm variant="mobile" {...props} /> : null;
  }

  it("Close keeps the draft, and Discard has a button of its own", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    render(<Phone />);
    await pass(0);
    fireEvent.change(screen.getByTestId("editor"), {
      target: { value: "on the go" },
    });
    await press(screen.getByRole("button", { name: "Close" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(onServer?.bodyText).toBe("on the go");
    expect(saidSaved()).toBe(true);

    act(() => openNew());
    await pass(0);
    await press(screen.getByRole("button", { name: "Discard" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("editor")).toBeNull();
    expect(onServer).toBeNull();
  });
});
