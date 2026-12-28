import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What is typed in the chat box stays in the browser tab until it is sent
 * (see docs/sending.md).
 */
const api = vi.hoisted(() => ({
  replyToEmail: vi.fn(),
  sendEmail: vi.fn(),
  fetchDraft: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
}));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [{ undoSendSeconds: 0 }, () => {}],
}));

/** Opens a conversation, with the modules as they are after a page load. */
async function open(personEmail: string) {
  const { default: ChatQuickReply } =
    await import("@/components/ChatQuickReply");
  return render(
    <ChatQuickReply
      inboxAddress="support@acme.dev"
      latestReceivedEmailId="em_1"
      personEmail={personEmail}
      onSent={() => {}}
    />,
  );
}

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const send = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  });
const keys = () =>
  api.replyToEmail.mock.calls.map((call) => call[1].idempotencyKey);

beforeEach(() => {
  sessionStorage.clear();
  vi.resetModules();
  vi.clearAllMocks();
  api.fetchDraft.mockResolvedValue(null);
  api.saveDraft.mockResolvedValue({});
  api.deleteDraft.mockResolvedValue(true);
  api.replyToEmail.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe("ChatQuickReply: text that was not sent", () => {
  it("is there when its conversation opens again, and only there", async () => {
    const first = await open("buyer@example.com");
    type("half a thought");
    first.unmount();

    const other = await open("someone@example.com");
    expect(box().value).toBe("");
    other.unmount();

    await open("buyer@example.com");
    expect(box().value).toBe("half a thought");
  });

  it("is a draft with a warning after a reload in the middle of a send", async () => {
    api.replyToEmail.mockReturnValueOnce(new Promise(() => {}));
    const first = await open("buyer@example.com");
    type("on its way");
    await send();
    const { tabDrafts } = await import("@/lib/unsent-drafts");
    const { copyOwner } = await import("@/lib/draft-copy");
    expect(tabDrafts(copyOwner("u1"))).toEqual([]);
    first.unmount();
    vi.resetModules();

    await open("buyer@example.com");
    expect(box().value).toBe("");
    const after = await import("@/lib/unsent-drafts");
    const { copyOwner: owner } = await import("@/lib/draft-copy");
    expect(after.tabDrafts(owner("u1"))).toEqual([
      expect.objectContaining({
        id: `tab:${keys()[0]}`,
        contextKey: expect.stringMatching(/^draft:/),
        replyToEmailId: "em_1",
        maybeSent: true,
      }),
    ]);
  });
});
