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
import { fetchDraft, fetchStats, saveDraft, sendEmail } from "@/lib/api";

/** What the two new-message windows say when Send cannot go ahead. */
vi.mock("@/lib/api", () => ({
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(),
  fetchStats: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(() => Promise.resolve()),
  publishDraft: vi.fn(() => Promise.resolve()),
  fetchTemplates: vi.fn(() => Promise.resolve([])),
  fetchGroupedPeople: vi.fn(() => Promise.resolve({ data: [] })),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [{ undoSendSeconds: 0 }, () => {}],
}));
vi.mock("@/themes/outlook/sendUndo", () => ({
  useUndoSendSetting: () => [{ undoSendSeconds: 0 }, () => {}],
}));
// Outlook keeps the inboxes for the life of the page.
const identities = vi.hoisted(() => ({ recipients: ["support@acme.dev"] }));
vi.mock("@/themes/outlook/useConversation", async (original) => ({
  ...(await original<object>()),
  useIdentities: () => ({ ...identities, senderIdentities: [], loaded: true }),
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

const mSend = vi.mocked(sendEmail);
let confirm: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionStorage.clear();
  mSend.mockReset().mockResolvedValue({} as never);
  vi.mocked(saveDraft)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(fetchDraft).mockReset().mockResolvedValue(null);
  identities.recipients = ["support@acme.dev"];
  vi.mocked(fetchStats)
    .mockReset()
    .mockImplementation(
      async () =>
        ({ recipients: identities.recipients, senderIdentities: [] }) as never,
    );
  confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const GOOD: ComposePrefill = {
  to: "buyer@example.com",
  subject: "Hello",
  bodyHtml: "<p>Hi</p>",
  bodyText: "Hi",
};
const big = () => {
  const file = new File(["x"], "video.mov");
  Object.defineProperty(file, "size", { value: 26 * 1024 * 1024 });
  return file;
};

describe.each([
  {
    name: "ComposeModal",
    to: "compose-to",
    sendId: "compose-send-button",
    ui: ({ files, ...prefill }: ComposePrefill) => (
      <ComposeModal
        open
        prefill={{ ...prefill, files }}
        onClose={() => {}}
        onReopen={() => {}}
      />
    ),
  },
  {
    name: "Outlook ComposeForm",
    to: "ol-compose-to",
    sendId: "ol-compose-send",
    ui: ({ files, ...prefill }: ComposePrefill) => (
      <OutlookComposeForm
        variant="pane"
        prefill={prefill}
        initialFiles={files}
        onClose={() => {}}
        onReopen={() => {}}
      />
    ),
  },
])("$name: Send", ({ name, to, sendId, ui }) => {
  const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));
  async function open(change: Partial<ComposePrefill>) {
    render(ui({ ...GOOD, ...change }));
    await settle();
  }
  const sendButton = () => screen.getByTestId(sendId) as HTMLButtonElement;
  async function press() {
    expect(sendButton().disabled).toBe(false);
    fireEvent.click(sendButton());
    await settle();
  }

  const problems: Array<
    [string, Partial<ComposePrefill>, string, "to" | "body" | "files"]
  > = [
    ["no recipient", { to: "" }, "Add a recipient.", "to"],
    [
      "a wrong address",
      { to: "buyer@example" },
      "This address does not look right: buyer@example",
      "to",
    ],
    ["no message", { bodyHtml: "" }, "Write a message before sending.", "body"],
    [
      "too large attachments",
      { files: [big()] },
      "Attachments are over 25 MB. Remove one to send.",
      "files",
    ],
  ];
  it.each(
    // e2e/specs/compose.spec.ts has the empty message of this one.
    problems.filter(
      ([what]) => name !== "ComposeModal" || what !== "no message",
    ),
  )("says so for %s, and puts focus there", async (_, change, text, field) => {
    await open(change);
    await press();
    expect(screen.getByText(text)).toBeTruthy();
    expect(document.activeElement).toBe(
      field === "to"
        ? document.getElementById(to)
        : field === "body"
          ? screen.getByTestId("editor")
          : screen.getByLabelText("Remove video.mov"),
    );
    expect(mSend).not.toHaveBeenCalled();
  });

  it.each([
    ["<p> \u00a0</p><p><br></p>", " \u00a0\n\n", 0],
    ['<p></p><img src="data:image/png;base64,AA==">', "", 1],
  ])("counts %s as a message only with an image", async (html, text, sent) => {
    await open({ bodyHtml: html, bodyText: text });
    await press();
    expect(mSend).toHaveBeenCalledTimes(sent);
    expect(!!screen.queryByText("Write a message before sending.")).toBe(!sent);
  });

  it("asks once before a message leaves without a subject", async () => {
    confirm.mockReturnValueOnce(false);
    await open({ subject: " " });
    await press();
    expect(confirm.mock.calls).toEqual([
      ["Send this message without a subject?"],
    ]);
    expect(document.activeElement).toBe(screen.getByLabelText("Subject"));
    expect(mSend).not.toHaveBeenCalled();
    await press();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(mSend).toHaveBeenCalledTimes(1);
  });

  it("is off for someone without an inbox, and says why", async () => {
    identities.recipients = [];
    await open({});
    expect(
      screen.getByText(
        "You have no inbox to send from. Ask an admin for access.",
      ),
    ).toBeTruthy();
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(screen.getByTestId("editor"), {
      key: "Enter",
      metaKey: true,
    });
    await settle();
    expect(mSend).not.toHaveBeenCalled();
  });

  it("says so for ⌘ + Enter too, until the field is right", async () => {
    await open({ to: "" });
    fireEvent.keyDown(screen.getByTestId("editor"), {
      key: "Enter",
      metaKey: true,
    });
    expect(screen.getByText("Add a recipient.")).toBeTruthy();
    fireEvent.change(document.getElementById(to)!, {
      target: { value: "o'hara+tag@mail.example.co.uk" },
    });
    expect(screen.queryByText("Add a recipient.")).toBeNull();
    await press();
    expect(mSend).toHaveBeenCalledTimes(1);
  });
});
