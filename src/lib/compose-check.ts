import { ccProblem } from "@/components/CcInput";
import type { CcEntry } from "@/lib/api";

// Effective backend cap is ~18MB on the Cloudflare email path; we cap the
// UI at 25MB and let the server reject the rest with a clear 413.
export const ATTACHMENT_CAP_BYTES = 25 * 1024 * 1024;

/** For someone without a single inbox: nothing they write can leave. */
export const NO_INBOX =
  "You have no inbox to send from. Ask an admin for access.";

export type ComposeField = "to" | "cc" | "body" | "files";

export interface SendProblem {
  field: ComposeField;
  text: string;
}

// Loose on purpose: the server has the last word, and no valid address may be
// refused here.
const LOOSE_ADDRESS = /.+@.+\..+/;

/** No text and no image: spaces and empty lines are not a message. */
export function isBlankHtml(html: string): boolean {
  if (!html) return true;
  const { body } = new DOMParser().parseFromString(html, "text/html");
  return !body.textContent?.trim() && !body.querySelector("img");
}

/** What a person sees of it: how the editor writes its HTML does not count. */
function visible(html: string | undefined): string {
  const { body } = new DOMParser().parseFromString(html ?? "", "text/html");
  const text = (body.textContent ?? "").replace(/\s+/g, "");
  return `${body.querySelectorAll("img").length} ${text}`;
}

interface Content {
  to?: string;
  cc?: CcEntry[];
  subject?: string;
  bodyHtml?: string;
}

/** Whether nobody changed the content that a composer was opened with. */
export function isAsOpened(now: Content, opened: Content): boolean {
  const people = ({ to, cc = [] }: Content) =>
    [to?.trim() ?? "", ...cc.map((c) => c.email)].join();
  return (
    people(now) === people(opened) &&
    (now.subject ?? "") === (opened.subject ?? "") &&
    visible(now.bodyHtml) === visible(opened.bodyHtml)
  );
}

/** Asks before a message leaves without a subject. */
export function subjectIsMeant(subject: string): boolean {
  return (
    !!subject.trim() || window.confirm("Send this message without a subject?")
  );
}

/** The first reason why a new message cannot be sent, or null. */
export function sendProblem(message: {
  to: string;
  cc: CcEntry[];
  bodyHtml: string;
  attachmentBytes: number;
}): SendProblem | null {
  const to = message.to.trim();
  if (!to) return { field: "to", text: "Add a recipient." };
  if (!LOOSE_ADDRESS.test(to))
    return { field: "to", text: `This address does not look right: ${to}` };
  const wrongCc = ccProblem(message.cc);
  if (wrongCc) return { field: "cc", text: wrongCc };
  if (isBlankHtml(message.bodyHtml))
    return { field: "body", text: "Write a message before sending." };
  if (message.attachmentBytes > ATTACHMENT_CAP_BYTES)
    return {
      field: "files",
      text: "Attachments are over 25 MB. Remove one to send.",
    };
  return null;
}
