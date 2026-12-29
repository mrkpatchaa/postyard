import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  deleteDraft,
  fetchDraft,
  fetchDraftList,
  fetchJmapDraftPreview,
  publishDraft,
  replyToEmail,
  saveDraft,
  sendEmail,
} from "@/lib/api";
import { mayHaveGone } from "@/lib/draft-copy";
import { SIGN_IN_OVER_EVENT, setPageUser } from "@/lib/page-user";

/**
 * Another tab can change who is signed in. What someone wrote names them, and
 * the server refuses it for anybody else (worker/src/index.ts).
 */
const answer = vi.fn();
const heard = vi.fn();
beforeEach(() => {
  answer.mockReset();
  heard.mockReset();
  vi.stubGlobal("fetch", answer);
  window.addEventListener(SIGN_IN_OVER_EVENT, heard);
  setPageUser("u1");
});
afterEach(() => {
  setPageUser(undefined);
  window.removeEventListener(SIGN_IN_OVER_EVENT, heard);
  vi.unstubAllGlobals();
});

const mail = { fromAddress: "support@acme.dev", bodyHtml: "<p>x</p>" };
const byAuthor = { ...mail, author: "u1" };
it.each([
  [
    "a new message",
    () => sendEmail({ ...byAuthor, to: "a@b.co", subject: "" }),
  ],
  ["a reply", () => replyToEmail("em_1", byAuthor)],
])("%s goes as its author after somebody else signed in", async (_, send) => {
  answer.mockResolvedValue(new Response("{}"));
  setPageUser("u2");
  await send();
  const [, { headers, body }] = answer.mock.calls[0];
  expect(new Headers(headers).get("X-Expected-User")).toBe("u1");
  expect(JSON.parse(body.get("payload"))).not.toHaveProperty("author");
});

it.each([
  ["a new message", () => sendEmail({ ...mail, to: "a@b.co", subject: "" })],
  ["a reply", () => replyToEmail("em_1", mail)],
  ["a draft", () => saveDraft({ contextKey: "compose" })],
  ["reading a draft", () => fetchDraft("compose")],
  ["the list of drafts", () => fetchDraftList()],
  ["a mail client's draft", () => fetchJmapDraftPreview("jmap:1")],
  ["publishing a draft", () => publishDraft("compose")],
  ["deleting a draft", () => deleteDraft("compose")],
])("%s names its author, and a refusal is no send", async (_, request) => {
  for (const [status, code] of [
    [401, undefined],
    [409, "OTHER_SIGN_IN"],
  ] as const) {
    answer.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Not you", code }), { status }),
    );
    const failed = await request().catch((error: unknown) => error);
    expect(mayHaveGone({ failed }, false)).toBe(false);
  }
  expect(heard).toHaveBeenCalledTimes(2);
  const headers = new Headers(answer.mock.calls[0][1].headers);
  expect(headers.get("X-Expected-User")).toBe("u1");
});
