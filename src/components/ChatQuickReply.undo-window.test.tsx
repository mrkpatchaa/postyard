import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatQuickReply from "@/components/ChatQuickReply";
import { replyToEmail, saveDraft } from "@/lib/api";
import { showToast, type ToastInit } from "@/lib/toast";

/**
 * The reply box while a sent reply waits out its undo window: a reply is in one
 * place only, and stays with its own conversation (docs/sending.md).
 */
vi.mock("@/lib/api", () => ({
  replyToEmail: vi.fn(),
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(async () => null),
  saveDraft: vi.fn(async () => ({})),
  deleteDraft: vi.fn(async () => true),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [{ undoSendSeconds: 30 }, () => {}],
}));

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const send = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await pass(0);
};
const undo = async () => {
  const toast = vi
    .mocked(showToast)
    .mock.calls.map((call) => call[0] as ToastInit)
    .find((t) => t.action?.label === "Undo");
  act(() => toast!.action!.onClick(() => {}));
  await pass(20);
};
const attach = (name: string) =>
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(["x"], name, { type: "text/plain" })] },
  });

const boxFor = (person: string, emailId: string, onSent = () => {}) => (
  <ChatQuickReply
    inboxAddress="support@acme.dev"
    latestReceivedEmailId={emailId}
    personEmail={person}
    onSent={onSent}
  />
);

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  vi.mocked(showToast).mockReset();
  vi.mocked(saveDraft).mockClear();
  vi.mocked(replyToEmail)
    .mockReset()
    .mockResolvedValue({} as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ChatQuickReply: a reply in its undo window", () => {
  it.each([
    ["Undo", "undo@example.com"],
    ["a failed send", "failed@example.com"],
  ])(
    "after %s, never lands in another conversation's box",
    async (how, buyer) => {
      vi.mocked(replyToEmail).mockRejectedValue(new Error("network down"));
      const onSent = vi.fn();
      const { rerender } = render(boxFor(buyer, "em_1", onSent));
      type("for the buyer");
      attach("quote.txt");
      await send();
      rerender(boxFor("someone@example.com", "em_2", onSent));
      type("for someone else");
      if (how === "Undo") await undo();
      else await pass(30_000);

      expect(box().value).toBe("for someone else");
      expect(screen.queryByText("quote.txt")).toBeNull();
      expect(screen.queryByText("network down")).toBeNull();

      // It is a draft, still a reply to its own message.
      expect(saveDraft).toHaveBeenCalledTimes(1);
      expect(vi.mocked(saveDraft).mock.calls[0][0]).toMatchObject({
        contextKey: expect.stringMatching(/^draft:/),
        to: buyer,
        bodyText: "for the buyer",
        replyToEmailId: "em_1",
      });
      rerender(boxFor(buyer, "em_1", onSent));
      expect(box().value).toBe("");
    },
  );

  it("after Undo, is a draft when the box has another text by now", async () => {
    render(boxFor("buyer@example.com", "em_1"));
    type("first");
    await send();
    type("second");
    await undo();
    expect(box().value).toBe("second");
    expect(saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ bodyText: "first", replyToEmailId: "em_1" }),
    );
  });
});
