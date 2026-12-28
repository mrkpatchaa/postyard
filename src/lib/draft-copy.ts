import { isSending } from "@/lib/send-key";
import type { CcEntry, Draft } from "@/lib/api";
import type { DraftValues } from "@/lib/use-draft-autosave";

/**
 * Text the server does not have yet, kept in this browser tab (see
 * docs/sending.md):
 *
 * - a copy of what is being written in a draft slot, until the server
 *   confirms it;
 * - a record of each message on its way out, until it is known to be sent.
 *
 * It is sessionStorage and not localStorage on purpose: it survives a reload,
 * but mail must not stay on a shared computer once the tab is closed. The
 * user id is in every key, so another account never sees it, and signing out in
 * this tab drops everything.
 */
const COPY = "postyard:draft:";
const SENDING = "postyard:sending:";

export const MAYBE_SENT =
  "This message may have been sent. Check Sent before you send it again.";

/** Who the text belongs to, and the sign-in it was typed under. */
export interface CopyOwner {
  userId: string;
  signIn: symbol;
}

/** Who and what a message of a conversation's reply box is for. */
export interface ChatTarget {
  /** The message it answers; null for a message that answers none. */
  emailId: string | null;
  /** Who it goes to when it answers none. */
  to: string;
  cc: CcEntry[];
  /** Who a reply reaches that follows the message's Reply-To. */
  replyRecipients: CcEntry[];
  /** Who a reply reaches that goes to the sender. */
  customer: { email: string; name?: string | null } | null;
  /** The subject it goes on from. */
  subject: string | null;
  /** The reply goes to the sender, not to the Reply-To. */
  toSender: boolean;
}

interface Copy {
  values: DraftValues;
  /** Of a reply box's text that was sent and came back. */
  target?: ChatTarget;
  at: number;
  /**
   * `textId`s of what the server was given of this text: a draft there with
   * one of them is an older version of it, any other is another text.
   */
  known?: string[];
}

export interface SendingRecord extends Copy {
  key: string;
  /** An earlier attempt may have gone out already. */
  again?: boolean;
  /** The text as it was sent, and the key of that request. */
  sent?: { id: string; key: string };
}

/** Names a text by its content, the same here and in the server's draft. */
export function textId(text: DraftValues | Draft): string {
  const to = "toAddress" in text ? text.toAddress : (text as DraftValues).to;
  const content = JSON.stringify([
    to || "",
    (text.cc ?? []).map((c) => [c.email, c.name || ""]),
    text.subject || "",
    text.bodyHtml || "",
    text.bodyText || "",
  ]);
  // cyrb53: 53 bits, short enough to keep beside the text.
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a =
    Math.imul(a ^ (a >>> 16), 2246822507) ^
    Math.imul(b ^ (b >>> 13), 3266489909);
  b =
    Math.imul(b ^ (b >>> 16), 2246822507) ^
    Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** The same people in the same order: a missing name is an empty one. */
export const sameCc = (a?: CcEntry[] | null, b?: CcEntry[] | null) =>
  textId({ cc: a ?? [] }) === textId({ cc: b ?? [] });

let signIn = Symbol();
// Settles with the sign-out that is under way.
let signingOut: Promise<void> | null = null;
// What was refused during that sign-out, to do in order if it fails.
let refused: Array<() => void> = [];

/** Null without a user: nothing is ever kept under a missing id. */
export function copyOwner(userId: string | null | undefined): CopyOwner | null {
  return userId ? { userId, signIn } : null;
}

const signedIn = (owner: CopyOwner | null): owner is CopyOwner =>
  !!owner && !signingOut && owner.signIn === signIn;

/** For what only changes storage: as `signedIn`, but done later if it fails. */
function mayStore(
  owner: CopyOwner | null,
  redo: () => void,
): owner is CopyOwner {
  if (signingOut && owner?.signIn === signIn) refused.push(redo);
  return signedIn(owner);
}

/** Whether this user has signed out since: nothing of theirs may be kept. */
export const hasSignedOut = (owner: CopyOwner | null): boolean =>
  !!owner && !signedIn(owner);

const prefixOf = (kind: string, owner: CopyOwner) =>
  `${kind}${encodeURIComponent(owner.userId)}:`;

function read<T extends Copy>(key: string): T | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return stored?.values ? stored : null;
  } catch {
    return null;
  }
}

/** False when storage is blocked or full. */
function write(key: string, value: Copy): boolean {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function drop(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Nothing stored.
  }
}

function keysFrom(prefix: string): string[] {
  try {
    return Object.keys(sessionStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
}

export const sameValues = (a: DraftValues, b: DraftValues) =>
  JSON.stringify(a) === JSON.stringify(b);

export function keepCopy(
  owner: CopyOwner | null,
  slot: string,
  values: DraftValues,
  known?: string[],
  target?: ChatTarget,
): boolean {
  if (!mayStore(owner, () => keepCopy(owner, slot, values, known, target)))
    return false;
  return write(prefixOf(COPY, owner) + slot, {
    values,
    at: Date.now(),
    known,
    target,
  });
}

export function readCopy(owner: CopyOwner | null, slot: string): Copy | null {
  return signedIn(owner) ? read(prefixOf(COPY, owner) + slot) : null;
}

export function dropCopy(owner: CopyOwner | null, slot: string): void {
  if (mayStore(owner, () => dropCopy(owner, slot)))
    drop(prefixOf(COPY, owner) + slot);
}

/**
 * This sign-in is over: drop everything this tab holds, and refuse what an
 * open composer or a send still in flight would write or request afterwards.
 */
export function dropAllCopies(): void {
  signIn = Symbol();
  refused = [];
  for (const kind of [COPY, SENDING]) keysFrom(kind).forEach(drop);
}

/**
 * Somebody else signed in, in another tab: nothing here may write or request
 * any more. What is on screen is kept first, for its author.
 */
export function endOtherSignIn(): void {
  for (const { keepNow } of onScreen) keepNow();
  signIn = Symbol();
  refused = [];
}

/**
 * Runs a sign-out. What is kept goes only once it has succeeded. Nothing is
 * read, written or requested meanwhile; if it fails, the sign-in goes on and
 * storage catches up with what was refused.
 */
export async function endSignIn<T extends { error?: unknown }>(
  signOut: () => Promise<T>,
): Promise<T> {
  // The last words, in case the page goes away before the answer.
  for (const { keepNow } of onScreen) keepNow();
  let settle = () => {};
  const mine = new Promise<void>((resolve) => (settle = resolve));
  signingOut = mine;
  try {
    const result = await signOut();
    if (!result.error) dropAllCopies();
    return result;
  } finally {
    if (signingOut === mine) {
      signingOut = null;
      // Empty when it succeeded.
      refused.splice(0).forEach((redo) => redo());
    }
    settle();
  }
}

/**
 * The sign-in as it is now, for work that is done later: the cookies there are
 * by then can be another user's.
 */
export function thisSignIn() {
  const at = signIn;
  return {
    /** Over, or a sign-out is under way. */
    ended: () => !!signingOut || signIn !== at,
    /** The same, once a sign-out under way has succeeded or failed. */
    async hasEnded() {
      while (signIn === at && signingOut) await signingOut;
      return signIn !== at;
    },
  };
}

/** Send was pressed: keep the message until it is sent or comes back. */
export function keepSending(
  owner: CopyOwner | null,
  key: string,
  slot: string,
  values: DraftValues,
  known?: string[],
  /** Send was pressed now: the key of its (last) request. */
  sentWith?: string,
): boolean {
  if (
    !mayStore(owner, () =>
      keepSending(owner, key, slot, values, known, sentWith),
    )
  )
    return false;
  const at = prefixOf(SENDING, owner) + key;
  // Records are shown in the order they were sent, also after an edit. Only a
  // message that may have gone out has one before it is sent.
  const before = read<SendingRecord>(at);
  return write(at, {
    slot,
    values,
    at: before?.at ?? Date.now(),
    known,
    again: !!before,
    sent: sentWith ? { id: textId(values), key: sentWith } : before?.sent,
  } as Copy);
}

/** What was kept when Send was pressed, with its slot. */
export function readRecord(
  owner: CopyOwner | null,
  key: string,
): (SendingRecord & { slot: string }) | null {
  return signedIn(owner) ? read(prefixOf(SENDING, owner) + key) : null;
}

/** The slot's messages on their way out, oldest first. */
export function readSending(
  owner: CopyOwner | null,
  slot: string,
): SendingRecord[] {
  if (!signedIn(owner)) return [];
  const prefix = prefixOf(SENDING, owner);
  return keysFrom(prefix)
    .map((at) => ({
      ...read<Copy & { slot: string }>(at)!,
      key: at.slice(prefix.length),
    }))
    .filter((record) => record.slot === slot)
    .sort((a, b) => a.at - b.at);
}

/** The slot's messages whose send a reload cut off. */
export function readInterrupted(
  owner: CopyOwner | null,
  slot: string,
): SendingRecord[] {
  return readSending(owner, slot).filter((record) => !isSending(record.key));
}

export function dropSending(owner: CopyOwner | null, key: string): void {
  if (mayStore(owner, () => dropSending(owner, key)))
    drop(prefixOf(SENDING, owner) + key);
}

/** A text that only this tab may have, by its draft slot. */
export interface TabText extends Copy {
  slot: string;
  /** Its message may have been sent, with this key. */
  key?: string;
}

/**
 * What the tab keeps, newest first: a conversation's reply box shows its own
 * text, and a message that this page is sending is not a draft.
 */
export function readTabTexts(owner: CopyOwner | null): TabText[] {
  if (!signedIn(owner)) return [];
  const copies = prefixOf(COPY, owner);
  const sending = prefixOf(SENDING, owner);
  return [
    ...keysFrom(copies).map((at) => ({
      ...read(at)!,
      slot: at.slice(copies.length),
    })),
    ...keysFrom(sending)
      .map((at) => ({
        ...read<TabText>(at)!,
        key: at.slice(sending.length),
      }))
      .filter((record) => !isSending(record.key)),
  ]
    .filter((text) => text.values && !text.slot.startsWith("box:"))
    .sort((a, b) => b.at - a.at);
}

interface OpenComposer {
  /** Writes what it shows, when that has changed. */
  keepNow(): void;
}
const onScreen = new Set<OpenComposer>();

/** An open composer. Call the result to end. */
export function registerComposer(composer: OpenComposer): () => void {
  onScreen.add(composer);
  return () => void onScreen.delete(composer);
}

/**
 * Whether the message may have gone out with its key. Not when the server
 * answered and refused it. After anything else (no answer, an error on the
 * way, an earlier attempt that is still running) nobody knows.
 */
export function mayHaveGone(
  outcome: "undone" | { failed: unknown },
  triedBefore: boolean,
): boolean {
  if (outcome === "undone") return triedBefore;
  // Read by shape, as in sendKeyProblem.
  const { status = 0, code } = (outcome.failed ?? {}) as {
    status?: number;
    code?: string;
  };
  // That key is another message's: this one gets a new key.
  if (code === "IDEMPOTENCY_KEY_REUSED") return false;
  const refused =
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    code !== "IDEMPOTENCY_IN_PROGRESS";
  return triedBefore || !refused;
}
