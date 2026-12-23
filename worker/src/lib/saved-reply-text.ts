/**
 * The text of a saved reply: its limits, and its variables.
 *
 * Imports nothing, so the worker (which refuses a bad text) and the browser
 * (which fills one in) share it through the `@worker` alias. These are not
 * email template tags: a saved reply never goes through `interpolate.ts`.
 */

export const MAX_SAVED_REPLY_NAME = 100;
export const MAX_SAVED_REPLY_BODY = 10_000;
const MAX_FALLBACK = 100;

export interface SavedReplyValues {
  /** The customer's name and address, when known. */
  name: string | null;
  email: string | null;
  /** The teammate who is writing. */
  myName: string;
}

const TAG = /\{\{([^{}]*)\}\}/g;
const CUSTOMER_VARIABLES = ["first_name", "name", "email"];

/** Windows line breaks become plain ones; spaces around the text go. */
export function normalizeSavedReply(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function parseTag(inner: string) {
  const [name, ...rest] = inner.split("|").map((part) => part.trim());
  return { name, fallbacks: rest };
}

function tagProblem(tag: string, inner: string): string | null {
  const { name, fallbacks } = parseTag(inner);
  if (name === "my_name") {
    return fallbacks.length === 0
      ? null
      : `${tag} takes no fallback. Write {{my_name}}.`;
  }
  if (!CUSTOMER_VARIABLES.includes(name)) {
    return `${tag} is not a variable. Use first_name, name, email or my_name.`;
  }
  if (fallbacks.length !== 1 || !fallbacks[0]) {
    return `${tag} needs a fallback for customers we know less about, such as {{${name}|there}}.`;
  }
  return fallbacks[0].length > MAX_FALLBACK
    ? `The fallback of {{${name}}} is over ${MAX_FALLBACK} characters.`
    : null;
}

/** Why a text cannot be saved, as a sentence, or null when it can. */
export function savedReplyProblem(body: string): string | null {
  for (const [tag, inner] of body.matchAll(TAG)) {
    const problem = tagProblem(tag, inner);
    if (problem) return problem;
  }
  return body.replace(TAG, "").includes("{{")
    ? "A {{ has no matching }}. Variables look like {{first_name|there}}."
    : null;
}

/** The name on one line, or null for none or for a bare address. */
export function usableName(name: string | null): string | null {
  const clean = (name ?? "").replace(/\s+/g, " ").trim();
  if (!clean || (clean.includes("@") && !clean.includes(" "))) return null;
  return clean;
}

/**
 * Fills the variables in, in one pass: a customer chooses their own name, so
 * a name that looks like a variable is text like any other. The result is
 * plain text and must never be parsed as HTML.
 */
export function fillSavedReply(body: string, values: SavedReplyValues): string {
  const name = usableName(values.name);
  const known: Record<string, string | null> = {
    name,
    first_name: name?.split(" ")[0].replace(/,$/, "") || null,
    email: values.email?.trim() || null,
    my_name: values.myName,
  };
  return body.replace(TAG, (tag, inner: string) => {
    if (tagProblem(tag, inner)) return tag;
    const { name: variable, fallbacks } = parseTag(inner);
    return known[variable] ?? fallbacks[0] ?? "";
  });
}
