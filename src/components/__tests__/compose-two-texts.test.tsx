import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import OutlookComposeForm from "@/themes/outlook/ComposeForm";
import { OutlookProvider, useOutlook } from "@/themes/outlook/context";
import type { ComposePrefill } from "@/pages/ComposeModal";
import {
  deleteDraft,
  fetchDraft,
  saveDraft,
  sendEmail,
  type Draft,
} from "@/lib/api";
import { showToast, type ToastInit } from "@/lib/toast";
import { copyOwner } from "@/lib/draft-copy";
import { tabDrafts } from "@/lib/unsent-drafts";
import { draftTable } from "@/test/draft-table";

/**
 * Two texts that want the one new message window (docs/sending.md): each has a
 * draft of its own, and no window writes over or deletes another text.
 */
vi.mock("@/lib/api", () => ({
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(),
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
vi.mock("@/lib/preferences", () => ({
  useUiTheme: () => "default",
  useLayoutSettings: () => [{}, () => {}],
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
      className="ProseMirror"
      value={content}
      onChange={(e) => onUpdate(`<p>${e.target.value}</p>`, e.target.value)}
    />
  ),
}));

type Open = (prefill?: ComposePrefill) => void;
let compose: Open;
// The rest of the dashboard: only how it opens the window matters here.
vi.mock("@/components/shell/PortalShell", () => ({ default: () => null }));
vi.mock("@/components/ComposeFab", () => ({ default: () => null }));
vi.mock("@/components/SendingPausedBanner", () => ({ default: () => null }));
vi.mock("@/lib/branding", () => ({
  useBranding: () => ({ webmcpEnabled: false }),
}));
vi.mock("@/agent/AgentContext", () => ({
  AgentContextProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/webmcp/registerTools", () => ({ WebMcpTools: () => null }));
vi.mock("@/webmcp/bridge", () => ({
  WebMcpBridgeProvider: ({
    openCompose,
    children,
  }: {
    openCompose: Open;
    children: ReactNode;
  }) => {
    compose = openCompose;
    return children;
  },
}));

function Dashboard() {
  return (
    <MemoryRouter>
      <DashboardLayout />
    </MemoryRouter>
  );
}
function OutlookMail() {
  const o = useOutlook();
  compose = o.openCompose;
  return o.compose ? (
    <OutlookComposeForm
      key={o.compose.id}
      variant="pane"
      prefill={o.compose.prefill}
      initialFiles={o.compose.files}
      initialError={o.compose.error}
      onClose={o.closeCompose}
      onReopen={o.openCompose}
    />
  ) : null;
}
function Outlook() {
  return (
    <OutlookProvider onTrayCompose={() => {}}>
      <OutlookMail />
    </OutlookProvider>
  );
}

const table = draftTable();
const { rows, put: save, texts: draftTexts } = table;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  rows.clear();
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.mocked(showToast).mockReset();
  vi.mocked(sendEmail)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(fetchDraft).mockReset().mockImplementation(table.fetchDraft);
  vi.mocked(saveDraft).mockReset().mockImplementation(table.saveDraft);
  vi.mocked(deleteDraft).mockReset().mockImplementation(table.deleteDraft);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const open = async (prefill?: ComposePrefill) => {
  act(() => compose(prefill));
  await pass(0);
};
const editor = () => screen.getByTestId("editor") as HTMLTextAreaElement;
const write = (value: string) =>
  fireEvent.change(editor(), { target: { value } });
const undo = async () => {
  const toast = vi
    .mocked(showToast)
    .mock.calls.map((call) => call[0] as ToastInit)
    .find((t) => t.action?.label === "Undo");
  act(() => toast!.action!.onClick(() => {}));
  await pass(0);
};

describe.each([
  {
    name: "ComposeModal",
    Ui: Dashboard,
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
])("$name: two texts", ({ Ui, toId, sendId, closeLabel, discardLabel }) => {
  const press = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    await pass(0);
  };
  const send = async () => {
    fireEvent.click(screen.getByTestId(sendId));
    await pass(0);
  };
  const to = () => document.getElementById(toId) as HTMLInputElement;
  async function sendFirst() {
    render(<Ui />);
    await open();
    fireEvent.change(to(), { target: { value: "buyer@example.com" } });
    write("first");
    await pass(2_000);
    await send();
    expect(screen.queryByTestId("editor")).toBeNull();
  }

  it("after Undo, the one written meanwhile is a draft of its own", async () => {
    await sendFirst();
    await open();
    write("second");
    await undo();
    expect(editor().value).toBe("<p>first</p>");
    await press(closeLabel);
    expect(draftTexts()).toEqual(["first", "second"]);

    await open();
    expect(editor().value).toBe("<p>first</p>");
    write("first, longer");
    await pass(2_000);
    expect(draftTexts()).toEqual(["first, longer", "second"]);
  });

  it("New message goes back to the open one", async () => {
    render(<Ui />);
    await open();
    fireEvent.change(to(), { target: { value: "buyer@example.com" } });
    write("being written");
    to().focus();
    await open();
    expect(editor().value).toBe("<p>being written</p>");
    expect(document.activeElement).toBe(editor());
  });

  it("a prefilled one leaves the open text in Drafts", async () => {
    render(<Ui />);
    await open();
    write("being written");
    await open({ to: "other@example.com", bodyHtml: "<p>prefilled</p>" });
    expect(editor().value).toBe("<p>prefilled</p>");
    expect(to().value).toBe("other@example.com");
    write("prefilled and more");
    await pass(2_000);
    expect(draftTexts()).toEqual(["being written", "prefilled and more"]);
  });

  it("a draft that loads late replaces nothing, and is kept", async () => {
    save({ contextKey: "compose", bodyText: "older" });
    let answer = () => {};
    vi.mocked(fetchDraft).mockImplementationOnce(
      (key) =>
        new Promise((resolve) => (answer = () => resolve(rows.get(key)!))),
    );
    render(<Ui />);
    await open();
    write("typed first");
    answer();
    await pass(0);
    expect(editor().value).toBe("<p>typed first</p>");
    await pass(2_000);
    expect(draftTexts()).toEqual(["older", "typed first"]);
  });

  it("Discard after Undo deletes only the message that came back", async () => {
    await sendFirst();
    await open();
    write("second");
    await pass(2_000);
    await undo();
    await press(discardLabel);
    expect(draftTexts()).toEqual(["second"]);

    // It is a draft of its own: the next message is a new one.
    await open();
    expect(editor().value).toBe("");
    expect(draftTexts()).toEqual(["second"]);
  });

  it("Discard after Undo deletes the message's older draft too", async () => {
    render(<Ui />);
    await open({ to: "buyer@example.com", bodyHtml: "<p>hello</p>" });
    write("older");
    await pass(2_000);
    write("newer");
    await send();
    await undo();
    await press(discardLabel);
    expect(draftTexts()).toEqual([]);
  });

  it("a send that ends late deletes only its own version", async () => {
    await sendFirst();
    // Saved elsewhere, in the same second as the one that is sent.
    const { updatedAt } = rows.get("compose")!;
    save({ contextKey: "compose", bodyText: "newer" }).updatedAt = updatedAt;
    await pass(31_000);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(draftTexts()).toEqual(["newer"]);
  });

  it("a send whose draft could not be read deletes nothing", async () => {
    render(<Ui />);
    await open({ to: "buyer@example.com", bodyHtml: "<p>hello</p>" });
    save({ contextKey: "compose", bodyText: "another one" });
    vi.mocked(fetchDraft).mockRejectedValueOnce(new Error("offline"));
    await send();
    await pass(31_000);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(draftTexts()).toEqual(["another one"]);
  });

  // The same person writes in another tab, or on another device.
  it("a draft that was changed elsewhere is not written over", async () => {
    render(<Ui />);
    await open();
    write("one");
    await pass(2_000);
    save({ contextKey: "compose", bodyText: "two" });
    write("one, and more");
    await pass(2_000);
    expect(draftTexts()).toEqual(["one, and more", "two"]);
    write("one, and more still");
    await pass(2_000);
    await press(closeLabel);
    expect(draftTexts()).toEqual(["one, and more still", "two"]);
  });

  it("closing a draft that nobody touched leaves the newer one alone", async () => {
    save({ contextKey: "compose", bodyText: "one", bodyHtml: "<p>one</p>" });
    render(<Ui />);
    await open();
    save({ contextKey: "compose", bodyText: "two" });
    await press(closeLabel);
    expect(draftTexts()).toEqual(["two"]);
  });

  it("while its saves fail, the older draft stays one draft", async () => {
    save({ contextKey: "compose", bodyText: "older" });
    vi.mocked(fetchDraft).mockImplementationOnce(
      () => new Promise(() => {}), // It never loads.
    );
    vi.mocked(saveDraft).mockImplementation(async (input) => {
      if (input.bodyText?.startsWith("too large")) throw new Error("refused");
      return table.saveDraft(input);
    });
    render(<Ui />);
    await open();
    for (const text of ["too large", "too large 2", "too large 3"]) {
      write(text);
      await pass(2_000);
    }
    expect(draftTexts()).toEqual(["older"]);
  });

  it("a prefilled window in which nobody wrote leaves no draft", async () => {
    render(<Ui />);
    await open({
      to: "other@example.com",
      subject: "Offer",
      bodyHtml: "prefilled <b>text</b>",
    });
    await pass(2_000);
    await press(closeLabel);
    expect(rows.size).toBe(0);
    expect(showToast).not.toHaveBeenCalled();
  });

  it("each message without an answer to its send is in Drafts, with its key", async () => {
    vi.mocked(sendEmail).mockRejectedValue(new Error("network down"));
    vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
    await sendFirst();
    await open();
    fireEvent.change(to(), { target: { value: "other@example.com" } });
    write("second");
    await send();
    await pass(31_000);
    await press(closeLabel);
    const keys = vi
      .mocked(sendEmail)
      .mock.calls.map((call) => call[0].idempotencyKey);
    const listed = tabDrafts(copyOwner("u1"));
    expect(listed.map((d) => d.id).sort()).toEqual(
      keys.map((key) => `tab:${key}`).sort(),
    );
    expect(new Set(listed.map((d) => d.contextKey)).size).toBe(2);
    expect(listed.every((d) => d.maybeSent)).toBe(true);
    const said = vi.mocked(showToast).mock.calls.map((c) => c[0].message);
    expect(said).not.toContain("Draft saved.");
  });

  it("Discard deletes the draft too when only its time has changed", async () => {
    render(<Ui />);
    await open();
    write("one");
    await pass(2_000);
    // Saved again as it was, in another tab.
    rows.set("compose", { ...rows.get("compose")!, updatedAt: 1 });
    await press(discardLabel);
    expect(rows.size).toBe(0);
  });

  it("a message that went out leaves no draft for another tab", async () => {
    vi.mocked(sendEmail).mockImplementation(async (message) => {
      table.accept(message);
      throw new Error("the answer was lost");
    });
    await sendFirst();
    expect(rows.size).toBe(1);
    await pass(33_000);
    // It is back, with its key: this tab keeps it, the server has none.
    expect(editor().value).toBe("<p>first</p>");
    expect(rows.size).toBe(0);
    await press(closeLabel);
    await pass(2_000);
    expect(rows.size).toBe(0);
    expect(tabDrafts(copyOwner("u1"))).toMatchObject([{ maybeSent: true }]);
    const said = vi.mocked(showToast).mock.calls.map((c) => c[0].message);
    expect(said).not.toContain("Draft saved.");
  });

  it("a message that the server never got is still a draft", async () => {
    vi.mocked(sendEmail).mockRejectedValue(new Error("network down"));
    await sendFirst();
    await pass(33_000);
    await press(closeLabel);
    expect(draftTexts()).toEqual(["first"]);
  });

  it("Discard covers a save that is on its way", async () => {
    let answer = () => {};
    vi.mocked(saveDraft).mockImplementationOnce(async (input) => {
      const draft = await table.saveDraft(input);
      await new Promise<void>((resolve) => (answer = resolve));
      return draft;
    });
    render(<Ui />);
    await open();
    write("throw this away");
    await pass(2_000);
    await press(discardLabel);
    answer();
    await pass(2_000);
    expect(rows.size).toBe(0);
    expect(screen.queryByTestId("editor")).toBeNull();
  });

  it("Discard covers a save that finds another text in its place", async () => {
    let answer = () => {};
    vi.mocked(saveDraft).mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return table.saveDraft(input);
    });
    render(<Ui />);
    await open();
    write("throw this away");
    await pass(2_000);
    save({ contextKey: "compose", bodyText: "from another tab" });
    await press(discardLabel);
    answer();
    await pass(4_000);
    expect(draftTexts()).toEqual(["from another tab"]);
  });

  it("a draft that went away elsewhere is not called saved, but saved again", async () => {
    save({ contextKey: "compose", bodyText: "one", bodyHtml: "<p>one</p>" });
    render(<Ui />);
    await open();
    rows.clear();
    await press(closeLabel);
    // Not in the place of the next new message.
    expect([...rows.keys()]).toEqual([expect.stringMatching(/^draft:/)]);
    expect(draftTexts()).toEqual(["one"]);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Your text is a draft of its own now.",
      }),
    );
  });

  it("without an answer, closing does not call a draft saved", async () => {
    save({ contextKey: "compose", bodyText: "one", bodyHtml: "<p>one</p>" });
    render(<Ui />);
    await open();
    vi.mocked(fetchDraft).mockRejectedValue(new Error("offline"));
    await press(closeLabel);
    expect(vi.mocked(showToast).mock.calls.map((c) => c[0].message)).toEqual([
      expect.stringMatching(/in this browser tab only/),
    ]);
    expect(tabDrafts(copyOwner("u1"))).toHaveLength(1);
  });

  it("a refused message never takes the key of one that may be sent", async () => {
    const fail: ((error: Error) => void)[] = [];
    const held = () => new Promise<never>((_, reject) => fail.push(reject));
    vi.mocked(sendEmail)
      .mockImplementationOnce(held)
      .mockImplementationOnce(held);
    await sendFirst();
    await open();
    fireEvent.change(to(), { target: { value: "other@example.com" } });
    write("second");
    await send();
    await pass(31_000);
    // Both answers at once: only the last one that came back is shown.
    fail[0](new Error("network down"));
    fail[1](Object.assign(new Error("no"), { status: 422 }));
    await pass(0);
    expect(editor().value).toBe("<p>second</p>");
    await send();
    await pass(31_000);
    const [first, , again] = vi.mocked(sendEmail).mock.calls;
    expect(again[0].bodyText).toBe("second");
    expect(again[0].idempotencyKey).not.toBe(first[0].idempotencyKey);
  });

  it("what the assistant wrote is a draft, also when closed unread", async () => {
    render(<Ui />);
    await open({
      to: "other@example.com",
      subject: "Offer",
      bodyHtml: "<p>prepared</p>",
      written: true,
    });
    await press(closeLabel);
    expect([...rows.values()]).toMatchObject([
      { toAddress: "other@example.com", bodyHtml: "<p>prepared</p>" },
    ]);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Draft saved." }),
    );
  });
});
