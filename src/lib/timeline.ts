import type { Email } from "@/lib/api";

/** Messages of one conversation, newest first, and where the older ones start. */
export interface Timeline {
  emails: Email[];
  /** Null (or missing) when the oldest message is loaded. */
  nextCursor?: string | null;
}

export function messageKey(email: Pick<Email, "type" | "id">): string {
  return `${email.type}:${email.id}`;
}

/** The server's order: newest first, then id, then received before sent. */
function newestFirst(a: Email, b: Email): number {
  if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return a.type === b.type ? 0 : a.type === "received" ? -1 : 1;
}

/**
 * Join a page into the loaded messages: one copy of each, the page's copy wins.
 *
 * With `refresh`, `page` is the first page read again. It says everything about
 * the messages up to its oldest one, so a loaded message in that range that it
 * doesn't have is gone. Older loaded messages stay, with their cursor, unless
 * so much new mail came in that the page no longer reaches the loaded ones: the
 * messages in between could never be loaded, so the page then starts afresh.
 */
export function mergeTimeline(
  loaded: Timeline,
  page: Timeline,
  { refresh = false }: { refresh?: boolean } = {},
): Timeline {
  const inPage = new Set(page.emails.map(messageKey));
  let kept = loaded.emails.filter((e) => !inPage.has(messageKey(e)));
  let nextCursor = page.nextCursor ?? null;
  if (refresh) {
    const oldest = [...page.emails].sort(newestFirst).at(-1);
    const reaches =
      !!oldest && loaded.emails.some((e) => newestFirst(e, oldest) <= 0);
    // No next page: nothing older exists any more.
    kept =
      oldest && reaches && nextCursor
        ? kept.filter((e) => newestFirst(e, oldest) > 0)
        : [];
    if (kept.length > 0) nextCursor = loaded.nextCursor ?? null;
  }
  return { emails: [...kept, ...page.emails].sort(newestFirst), nextCursor };
}

/** What marking these messages read sends: every received one. */
export function receivedIds(emails: Email[]): string[] {
  return emails.filter((e) => e.type === "received").map((e) => e.id);
}
