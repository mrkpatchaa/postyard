import type { SavedReply } from "@/lib/api";

const MAX_QUERY = 60;

/**
 * The `/…` being typed at the end of `before` (the text up to the cursor):
 * what follows the slash, and the length with the slash. Null unless the
 * slash starts a line or follows a space, so `1/2` and web addresses never
 * match, nor does a slash followed by a space.
 */
export function slashQuery(
  before: string,
): { query: string; length: number } | null {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const at = line.lastIndexOf("/");
  if (at === -1 || (at > 0 && !/\s/.test(line[at - 1]))) return null;
  const query = line.slice(at + 1);
  if (query.length > MAX_QUERY || /^\s/.test(query)) return null;
  return { query, length: query.length + 1 };
}

const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Replies whose name matches, then those whose text does. */
export function matchReplies(
  replies: SavedReply[],
  query: string,
): SavedReply[] {
  const q = fold(query.trim());
  if (!q) return replies;
  const named = replies.filter((r) => fold(r.name).includes(q));
  const texts = replies.filter(
    (r) => !named.includes(r) && fold(r.body).includes(q),
  );
  return [...named, ...texts];
}
