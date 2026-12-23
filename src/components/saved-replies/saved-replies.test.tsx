import { useState } from "react";
import type { Editor } from "@tiptap/react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Email, SavedReply } from "@/lib/api";
import TiptapEditor from "@/components/TiptapEditor";
import ReplyComposer from "@/components/ReplyComposer";
import ComposeModal from "@/pages/ComposeModal";
import OutlookInlineReply from "@/themes/outlook/InlineReply";
import { useSavedReplies, type SavedRepliesTarget } from "./useSavedReplies";
import { slashQuery } from "./slash";

const api = vi.hoisted(() => ({
  fetchSavedReplies: vi.fn(),
  fetchPersonName: vi.fn(),
  fetchEmail: vi.fn(),
  fetchPersonEmails: vi.fn(),
  fetchGroupedPeople: vi.fn(),
  fetchStats: vi.fn(),
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
}));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { name: "Sam" } } }),
}));

// jsdom has no layout; ProseMirror measures the text around the cursor.
Range.prototype.getClientRects = () =>
  [new DOMRect()] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const SUPPORT = "support@postyard.test";
const SALES = "sales@postyard.test";
const reply = (id: string, name: string, body: string): SavedReply => ({
  id,
  name,
  body,
  inbox: null,
  updatedAt: 1,
});
const REFUND = reply(
  "r1",
  "Refund steps",
  "Hi {{first_name|there}}\n\n{{my_name}}",
);

const onEscape = vi.fn();

function Box(target: SavedRepliesTarget) {
  const [html, setHtml] = useState("<p>Before after</p>");
  const savedReplies = useSavedReplies(target);
  return (
    <TiptapEditor
      content={html}
      onUpdate={setHtml}
      savedReplies={savedReplies}
    />
  );
}

const target = (over: Partial<SavedRepliesTarget> = {}) => ({
  inbox: SUPPORT,
  customer: { email: "ana@x.com", name: "Ana Kovač" },
  ...over,
});

function editor(): Editor {
  return (
    document.querySelector(".ProseMirror") as unknown as { editor: Editor }
  ).editor;
}
/** Types `text` after "Before ". */
function type(text: string) {
  act(() => {
    const e = editor();
    e.view.focus();
    e.commands.setTextSelection(8);
    for (const char of text) e.view.dispatch(e.state.tr.insertText(char));
  });
}
const press = (key: string, init = {}) =>
  fireEvent.keyDown(document.querySelector(".ProseMirror")!, { key, ...init });
const menu = () => screen.queryByRole("listbox", { name: "Saved replies" });
const names = () =>
  screen.queryAllByRole("option").map((o) => o.textContent ?? "");

beforeEach(() => {
  api.fetchSavedReplies.mockResolvedValue([REFUND]);
  api.fetchPersonName.mockResolvedValue(null);
  // As the reply window does, through Radix.
  document.addEventListener("keydown", onEscape, true);
});
afterEach(() => {
  document.removeEventListener("keydown", onEscape, true);
  cleanup();
  vi.resetAllMocks();
});

it("opens only on a slash that starts a word", () => {
  expect(slashQuery("Hello /re")).toEqual({ query: "re", length: 3 });
  expect(slashQuery("Hello\n/")).toEqual({ query: "", length: 1 });
  for (const text of ["1/2", "https://a.b/c", "/ ", "either / or", ""]) {
    expect(slashQuery(text), text).toBeNull();
  }
});

describe("the / menu in the rich editor", () => {
  it("replaces what was typed, keeps the rest, and one Undo takes it back", async () => {
    render(<Box {...target()} />);
    type("/refu");
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(api.fetchSavedReplies).toHaveBeenCalledWith(SUPPORT);

    press("Enter");
    expect(editor().getHTML()).toBe(
      "<p>Before Hi Ana</p><p></p><p>Samafter</p>",
    );
    expect(menu()).toBeNull();
    // The cursor is after what went in.
    act(() => editor().view.dispatch(editor().state.tr.insertText("!")));
    expect(editor().getText()).toContain("Sam!after");

    act(() => void editor().commands.undo());
    act(() => void editor().commands.undo());
    expect(editor().getHTML()).toBe("<p>Before /refuafter</p>");
  });

  it("puts a name in as text, and falls back without one", async () => {
    const { rerender } = render(
      <Box
        {...target({ customer: { email: "a@x.com", name: "<img/src=x>" } })}
      />,
    );
    type("/");
    await waitFor(() => expect(menu()).not.toBeNull());
    press("Tab");
    expect(editor().getText()).toContain("Hi <img/src=x>");
    expect(document.querySelector(".ProseMirror img[src=x]")).toBeNull();

    rerender(<Box {...target({ customer: { email: "b@x.com" } })} />);
    act(() => void editor().commands.setContent("<p>Before after</p>"));
    type("/");
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(api.fetchPersonName).toHaveBeenCalledWith("b@x.com");
    press("Enter");
    expect(editor().getText()).toContain("Hi there");
  });

  it("follows From, and drops a late answer for the previous one", async () => {
    let answerSupport!: (r: SavedReply[]) => void;
    api.fetchSavedReplies.mockImplementation((inbox: string) =>
      inbox === SUPPORT
        ? new Promise((resolve) => (answerSupport = resolve))
        : Promise.resolve([reply("s1", "Price list", "Prices")]),
    );
    const { rerender } = render(<Box {...target()} />);
    type("/");
    rerender(<Box {...target({ inbox: SALES })} />);
    await waitFor(() => expect(names().join()).toContain("Price list"));
    await act(async () => answerSupport([REFUND]));
    expect(names()).toHaveLength(1);
    expect(names()[0]).toContain("Price list");
  });

  it("shows nothing without saved replies, or without a match", async () => {
    api.fetchSavedReplies.mockResolvedValue([]);
    const { unmount } = render(<Box {...target()} />);
    type("/");
    await act(async () => {});
    expect(menu()).toBeNull();
    unmount();

    api.fetchSavedReplies.mockResolvedValue([REFUND]);
    render(<Box {...target()} />);
    type("/ref");
    await waitFor(() => expect(menu()).not.toBeNull());
    act(() => editor().view.dispatch(editor().state.tr.insertText("x")));
    expect(menu()).toBeNull();
  });

  it("goes by the text when a key is ahead of the list on screen", async () => {
    api.fetchSavedReplies.mockResolvedValue([
      REFUND,
      reply("r3", "Refusal", "Sorry"),
    ]);
    render(<Box {...target()} />);
    type("/re");
    await waitFor(() => expect(names()).toHaveLength(2));
    act(() => {
      editor().view.dispatch(editor().state.tr.insertText("fus"));
      press("Enter");
    });
    expect(editor().getText()).toBe("Before Sorryafter");
  });

  it("chooses nothing on the Enter that ends a composition in Safari", async () => {
    render(<Box {...target()} />);
    type("/ref");
    await waitFor(() => expect(menu()).not.toBeNull());
    press("Enter", { keyCode: 229 });
    expect(editor().getText()).toContain("Before /ref");
  });

  it("Esc closes only the menu; ⌘Enter is left to the composer", async () => {
    render(<Box {...target()} />);
    type("/ref");
    await waitFor(() => expect(menu()).not.toBeNull());
    press("Enter", { metaKey: true });
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(menu()).not.toBeNull();

    press("Escape");
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
    expect(editor().getText()).toBe("Before /refafter");
    act(() => editor().view.dispatch(editor().state.tr.insertText("u")));
    expect(menu()).toBeNull();
    press("Escape");
    expect(onEscape).toHaveBeenCalledTimes(2);
  });
});

describe("who the customer is", () => {
  const received = {
    id: "e1",
    type: "received",
    personId: null,
    recipient: SUPPORT,
    fromAddress: "robot@shop.com",
    toAddress: null,
    subject: "Order",
    bodyHtml: null,
    bodyText: "Hello",
    cc: [],
    timestamp: 1_800_000_000,
  } as unknown as Email;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    api.fetchSavedReplies.mockResolvedValue([
      reply("r2", "Who", "{{name|nobody}} {{email|nowhere}}"),
    ]);
    api.fetchStats.mockResolvedValue({
      recipients: [SUPPORT],
      senderIdentities: [],
    });
    api.fetchDraft.mockResolvedValue(null);
    api.saveDraft.mockResolvedValue({});
    api.deleteDraft.mockResolvedValue({});
  });

  async function insertFirst() {
    await waitFor(() =>
      expect(document.querySelector(".ProseMirror")).not.toBeNull(),
    );
    act(() => {
      editor().view.focus();
      editor().view.dispatch(editor().state.tr.insertText("/"));
    });
    await waitFor(() => expect(menu()).not.toBeNull());
    await act(async () => {});
    press("Enter");
    return editor().getText();
  }

  it("is the Reply-To address when the reply follows it, else the sender", async () => {
    api.fetchEmail.mockResolvedValue({
      ...received,
      replyRecipients: [{ email: "ana@x.com", name: "Ana Kovač" }],
    });
    render(
      <ReplyComposer
        emailId="e1"
        personName="Shop robot"
        personEmail="robot@shop.com"
        recipients={[SUPPORT]}
        senderIdentities={[]}
        onClose={() => {}}
        onSent={() => {}}
      />,
    );
    await screen.findByTestId("reply-to-hint");
    expect(await insertFirst()).toBe("Ana Kovač ana@x.com");

    fireEvent.click(screen.getByLabelText("Reply to the sender instead"));
    act(() => void editor().commands.clearContent(true));
    expect(await insertFirst()).toBe("Shop robot robot@shop.com");
  });

  it("is the new To when the open window is filled in again", async () => {
    api.fetchPersonName.mockResolvedValue(null);
    api.fetchGroupedPeople.mockResolvedValue({
      data: [
        { id: "p1", type: "person", email: "ana@x.com", name: "Ana Kovač" },
      ],
    });
    const { rerender } = render(<ComposeModal open onClose={() => {}} />);
    fireEvent.change(await screen.findByLabelText("To"), {
      target: { value: "ana" },
    });
    fireEvent.focus(screen.getByLabelText("To"));
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Ana/ }));
    expect(await insertFirst()).toBe("Ana Kovač ana@x.com");

    rerender(
      <ComposeModal open onClose={() => {}} prefill={{ to: "bob@y.com" }} />,
    );
    await waitFor(() => expect(editor().getText()).toBe(""));
    expect(await insertFirst()).toBe("nobody bob@y.com");
  });

  it("is the sender in an Outlook group conversation, not everyone shown", async () => {
    api.fetchPersonName.mockImplementation(async (email: string) =>
      email === "robot@shop.com" ? "Shop robot" : null,
    );
    render(
      <OutlookInlineReply
        email={received}
        mode="reply"
        itemKey="g1"
        counterpart="Ana Kovač, Shop robot"
        onClose={() => {}}
        onSent={() => {}}
      />,
    );
    expect(await insertFirst()).toBe("Shop robot robot@shop.com");
  });
});
