import type { Draft, SentDraft } from "@/lib/api";
import { drafts } from "@/lib/draft-requests";
import {
  dropCopy,
  dropSending,
  hasSignedOut,
  keepCopy,
  keepSending,
  mayHaveGone,
  readCopy,
  readRecord,
  readSending,
  sameValues,
  textId,
  type CopyOwner,
} from "@/lib/draft-copy";
import { dispatchDraftsChanged } from "@/lib/inbox-events";
import { showToast } from "@/lib/toast";
import type { DraftValues } from "@/lib/use-draft-autosave";

/**
 * A text that is written and not sent, wherever it is shown. It has one draft
 * slot, which holds everything of it: the server's draft, the tab's copy and,
 * when it may have been sent, the key and the warning.
 *
 * One rule keeps two texts apart: a slot belongs to the text that is in it.
 * Any other text that wants it gets a slot of its own (`draft:<id>`, listed
 * under Drafts), and nothing is moved or written over.
 */
export interface UnsentText {
  owner: CopyOwner | null;
  slot: string;
  /**
   * The draft the server has of it, as this page read or wrote it: null for
   * none, undefined when nobody looked yet.
   */
  base?: Draft | null;
  /**
   * `textId`s of what the server was given of it, oldest first: a draft with
   * one of them is a version of this text.
   */
  known: string[];
  /** The message may have been sent, with this key. */
  key?: string;
  /** Saves on their way: `base` can be behind meanwhile. */
  saving?: number;
  /** Settles with the last save, also when that had to take another slot. */
  saved?: Promise<unknown>;
  /** It is to be deleted: a save that comes back must not save it again. */
  dropped?: boolean;
  /** It left a slot where its draft was changed or deleted: say so once. */
  tell?: boolean;
}

export const ownSlot = () => `draft:${crypto.randomUUID()}`;

/**
 * One request at a time per draft slot, so that a slow old save cannot land
 * after a newer one. A request that is still waiting when a newer one of the
 * same composer comes is skipped.
 *
 * A request belongs to the user it was made for. One that is still waiting
 * when they sign out is not made: it would use the cookies there are by then,
 * which can be another user's (a sign-in in another tab).
 */
const lanes = new Map<string, { done: Promise<void>; by: symbol }>();

/**
 * Resolves to whether it ran and the same composer made no newer one
 * meanwhile. Rejects when it failed, or was not made because of a sign-out.
 */
function inOrder(
  slot: string,
  by: symbol,
  request: () => Promise<unknown>,
): Promise<boolean> {
  const before = lanes.get(slot);
  const lane = { done: Promise.resolve(), by };
  lanes.set(slot, lane);
  const isNewest = () => lanes.get(slot) === lane;
  const outdated = () => !isNewest() && lanes.get(slot)?.by === by;
  const start = async () => {
    if (outdated()) return false;
    await request();
    return !outdated();
  };
  const result = before ? before.done.then(start) : start();
  lane.done = result
    .catch(() => {})
    .then(() => {
      if (isNewest()) lanes.delete(slot);
    });
  return result;
}

/** Resolves once the last save or delete of this slot is over, failed or not. */
export function settled(slot: string): Promise<void> {
  return lanes.get(slot)?.done ?? Promise.resolve();
}

/** Slots of messages on their way out: a composer must not show those. */
const out = new Map<string, number>();
export const isOut = (slot: string): boolean => out.has(slot);

/** Holds the slot until the message is sent or comes back. */
export function holdSlot(slot: string): () => void {
  out.set(slot, (out.get(slot) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = out.get(slot)! - 1;
    if (left) out.set(slot, left);
    else out.delete(slot);
  };
}

/** Whether this tab knows another text in the slot. */
export function isTaken(
  { owner, slot, key }: Pick<UnsentText, "owner" | "slot" | "key">,
  values?: DraftValues,
): boolean {
  const copy = readCopy(owner, slot);
  return (
    isOut(slot) ||
    // During a sign-out nobody can tell.
    hasSignedOut(owner) ||
    (!!copy && !(values && sameValues(copy.values, values))) ||
    readSending(owner, slot).some((record) => record.key !== key)
  );
}

/** This is about to be sent to the server, and one day is there. */
function note(text: UnsentText, values: DraftValues): string {
  const id = textId(values);
  if (!text.known.includes(id)) {
    text.known.push(id);
    // The confirmed one and the last that got no answer.
    if (text.known.length > 4) text.known.splice(1, 1);
  }
  return id;
}

/** Keeps the text in the tab. False when it cannot. */
export function keepInTab(
  text: UnsentText,
  values: DraftValues,
  /** Send was pressed: the key of its last request. */
  sentWith?: string,
): boolean {
  note(text, values);
  const { owner, slot, known, key } = text;
  return key
    ? keepSending(owner, key, slot, values, known, sentWith)
    : keepCopy(owner, slot, values, known);
}

export function dropFromTab({ owner, slot, key }: UnsentText): void {
  if (key) dropSending(owner, key);
  else dropCopy(owner, slot);
}

/** Read by shape, so that tests can replace the API module. */
const isChanged = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === "DRAFT_CHANGED";

/** The server's draft, when that is a version of this text. */
async function ownDraft(text: UnsentText): Promise<Draft | null> {
  const there = await drafts.get(text.owner, text.slot);
  return there && [...text.known, textId({})].includes(textId(there))
    ? there
    : null;
}

const MOVED = new Error("The text has another slot by now");

/** The key that this very text was sent with, when that may have gone out. */
function sentWith({ owner, key }: UnsentText, values: DraftValues) {
  const sent = key ? readRecord(owner, key)?.sent : undefined;
  return sent?.id === textId(values) ? sent.key : undefined;
}

/**
 * Saves the text over its own last version only. When that draft was changed
 * or deleted from another tab or device, this text gets a slot of its own. The
 * text of a message that went out is not saved: it is no draft. Resolves to
 * whether nothing newer was asked for meanwhile.
 */
export function saveText(
  text: UnsentText,
  values: DraftValues,
  by = Symbol(),
): Promise<boolean> {
  text.dropped = false;
  const saved = saveInSlot(text, values, by);
  text.saved = saved.catch(() => {});
  return saved;
}

function saveInSlot(
  text: UnsentText,
  values: DraftValues,
  by: symbol,
): Promise<boolean> {
  const { owner, slot } = text;
  const id = note(text, values);
  const sent = sentWith(text, values);
  const write = (replaces: Draft | null) =>
    drafts.save(owner, {
      contextKey: slot,
      ...values,
      replaces,
      ...(sent ? { sentWith: sent } : {}),
    });
  text.saving = (text.saving ?? 0) + 1;
  return inOrder(slot, by, async () => {
    if (text.slot !== slot) throw MOVED;
    try {
      text.base = await write(
        text.base === undefined ? await ownDraft(text) : text.base,
      ).catch(async (error) => {
        if (!isChanged(error)) throw error;
        // An answer that was lost: still this text's. The draft it had is
        // gone: that was sent or discarded, and is not brought back.
        const own = await ownDraft(text);
        if (!own && text.base) throw error;
        return write(own);
      });
    } catch (error) {
      if (!isChanged(error)) {
        // Without an answer nobody knows whether it landed: look next time.
        text.base = undefined;
        throw error;
      }
      const copy = readCopy(owner, slot);
      if (!text.key) dropCopy(owner, slot);
      Object.assign(text, { slot: ownSlot(), base: null, tell: true });
      keepInTab(text, copy?.values ?? values);
      throw MOVED;
    }
    text.known.splice(0, Math.max(0, text.known.indexOf(id)));
    if (!text.tell) return;
    text.tell = false;
    showToast({
      kind: "info",
      message: "Your text is a draft of its own now.",
      description:
        "The draft it was in was changed, sent or discarded somewhere else.",
    });
    dispatchDraftsChanged();
  })
    .finally(() => text.saving!--)
    .catch((error) => {
      if (error !== MOVED) throw error;
      return !text.dropped && saveInSlot(text, values, by);
    });
}

/**
 * Asks the server whether it still has this saved text, and saves it as a
 * draft of its own when its draft is gone. "newer" when that draft was
 * changed somewhere else: it is left alone.
 */
export async function confirmText(
  text: UnsentText,
  values: DraftValues,
  by: symbol,
): Promise<"saved" | "newer"> {
  const there = await drafts.get(text.owner, text.slot);
  if (there && textId(there) === textId(values)) return "saved";
  if (there && there.id === text.base?.id) return "newer";
  await saveText(text, values, by);
  return "saved";
}

/** The draft that a send of this text is made from, once its saves are over. */
export async function sentDraft(
  text: UnsentText,
): Promise<SentDraft | undefined> {
  await text.saved;
  try {
    const { base } = text;
    const draft =
      base === undefined && text.known.length > 0 ? await ownDraft(text) : base;
    return draft?.version
      ? { contextKey: text.slot, version: draft.version }
      : undefined;
  } catch {
    // The message matters more than its draft, which is deleted afterwards.
    return undefined;
  }
}

/** Deletes the server's draft while it is a version of this text. */
export function deleteText(text: UnsentText, by = Symbol()): Promise<unknown> {
  const { owner, slot } = text;
  text.dropped = true;
  return inOrder(slot, by, async () => {
    const last = text.base === undefined ? await ownDraft(text) : text.base;
    if (last && (await drafts.delete(owner, slot, last)) === false) {
      const newer = await ownDraft(text);
      if (newer) await drafts.delete(owner, slot, newer);
    }
    text.base = null;
  });
}

/** Best effort: mail clients get the draft with its next publish. */
export const publishText = ({ owner, slot }: UnsentText) =>
  void drafts.publish(owner, slot).catch(() => {});

/** For a text on its way to the composer that opens on `slot` with it. */
export function handOver(text: UnsentText, values: DraftValues): UnsentText {
  if (isTaken(text)) text.slot = ownSlot();
  keepInTab(text, values);
  return text;
}

/** Files of texts that no composer shows. No draft keeps them. */
const files = new Map<string, { owner: CopyOwner | null; files: File[] }>();

/** Once. */
export function takeFiles(slot: string): File[] {
  const kept = files.get(slot);
  files.delete(slot);
  return kept && !hasSignedOut(kept.owner) ? kept.files : [];
}

/**
 * For a text that no composer shows: it becomes a draft, with its key and its
 * warning if it has them, and the person is told where it is.
 */
export async function keepAsDraft(
  text: UnsentText,
  values: DraftValues,
  attached: File[] = [],
): Promise<void> {
  const { owner } = text;
  if (isTaken(text, values))
    Object.assign(text, { slot: ownSlot(), base: null });
  const inTab = keepInTab(text, values);
  if (attached.length > 0) files.set(text.slot, { owner, files: attached });
  const saved = await saveText(text, values).then(
    () => true,
    () => false,
  );
  if (hasSignedOut(owner)) return;
  if (saved && !text.key) dropCopy(owner, text.slot);
  dispatchDraftsChanged();
  tellWhere(saved ? "server" : inTab ? "tab" : "nowhere");
}

/** Says where a text is that is on no screen. */
export function tellWhere(where: "server" | "tab" | "nowhere"): void {
  showToast(
    {
      server: { kind: "info", message: "Your unsent text is in Drafts." },
      tab: {
        kind: "error",
        message: "Your unsent text is in Drafts, in this browser tab only.",
      },
      nowhere: { kind: "error", message: "Your unsent text was not saved." },
    }[where] as Parameters<typeof showToast>[0],
  );
}

/**
 * The message was undone or failed: it is a draft again, in its own slot, for
 * the composer that opens with it. When none does, `keepAsDraft` follows.
 *
 * One that may have gone out keeps its record, and with it its key and its
 * warning, until it is known to be sent or is discarded.
 */
export function returnText(
  owner: CopyOwner | null,
  key: string,
  /** The composer's `contextKey`. */
  contextKey: string,
  values: DraftValues,
  outcome: "undone" | { failed: unknown },
): UnsentText {
  const record = readRecord(owner, key);
  const text: UnsentText = {
    owner,
    slot: record?.slot ?? contextKey,
    known: record?.known ?? [],
  };
  if (mayHaveGone(outcome, !!record?.again)) text.key = key;
  // Storage may not have room for both.
  else dropSending(owner, key);
  if (isTaken(text, values))
    Object.assign(text, { slot: ownSlot(), base: null });
  keepInTab(text, values);
  return text;
}
