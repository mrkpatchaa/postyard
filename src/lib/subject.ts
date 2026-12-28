/** What a chat message goes out with when there is no subject to use. */
export const NO_SUBJECT = "(no subject)";

/** The subject of an answer to a message, or "" when that one has none. */
export function replySubject(subject: string | null | undefined): string {
  const base = (subject ?? "").trim();
  if (!base || base === NO_SUBJECT) return "";
  return /^re:/i.test(base) ? base : `Re: ${base}`;
}

/** A subject without the "Re:" and "Fwd:" (or "Fw:", "Re[2]:") in front. */
export function plainSubject(subject: string | null | undefined): string {
  const plain = (subject ?? "")
    .replace(/^(\s*(re|fwd?)(\[\d+\])?\s*:)+/i, "")
    .trim();
  return plain === NO_SUBJECT ? "" : plain;
}
