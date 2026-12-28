import { useEffect, useRef, useState } from "react";
import type { CcEntry, Draft, SentDraft } from "@/lib/api";
import { drafts } from "@/lib/draft-requests";
import {
  MAYBE_SENT,
  dropCopy,
  hasSignedOut,
  readCopy,
  readInterrupted,
  readSending,
  registerComposer,
  sameCc,
  sameValues,
  textId,
} from "@/lib/draft-copy";
import {
  confirmText,
  deleteText,
  dropFromTab,
  holdSlot,
  isTaken,
  keepAsDraft,
  keepInTab,
  ownSlot,
  publishText,
  saveText,
  sentDraft,
  settled,
  tellWhere,
  type UnsentText,
} from "@/lib/unsent-text";
import { dispatchDraftsChanged } from "@/lib/inbox-events";
import { forgetSendKey, resumeSend } from "@/lib/send-key";
import { showToast } from "@/lib/toast";
import { useCopyOwner } from "@/lib/use-copy-owner";

/** Where the draft stands, for a "Draft saved" indicator. */
export type DraftStatus = "idle" | "saving" | "saved" | "error";

/**
 * Shared drafts: after this long without an edit, the saved draft is published
 * to JMAP (a new immutable revision), besides the publish on close.
 */
export const PUBLISH_IDLE_MS = 60_000;

export interface DraftValues {
  fromAddress?: string;
  to?: string;
  cc?: CcEntry[];
  subject?: string;
  bodyHtml?: string;
  bodyText?: string;
  replyToEmailId?: string | null;
}

interface UseDraftAutosaveOptions {
  /**
   * Identity of the compose surface: "compose" or `reply:<emailId>`. Its text
   * has that draft slot, unless another text is in it.
   */
  contextKey: string;
  /** True while the composer is open. Autosave only runs when enabled. */
  enabled: boolean;
  /** Current field values, mirrored on every render. */
  values: DraftValues;
  /**
   * Whether the draft has meaningful content. When false, autosave skips
   * saving and removes any previously saved draft (implicit discard).
   */
  isEmpty: boolean;
  /**
   * Hydrate the composer from a saved draft found on open. Called at most
   * once per open. Skipped entirely when `restore` is false. `notice` is set
   * when the message may have been sent, and must be shown.
   */
  onRestore: (draft: Draft, notice?: string) => void;
  /**
   * Whether to restore a saved draft on open. Callers pass false when the
   * composer opens with an explicit prefill that should win.
   */
  restore: boolean;
  /**
   * The composer opens with a text that was in another one, or that came back
   * from a send: it keeps its slot, its key and its warning.
   */
  text?: UnsentText | null;
  /**
   * Changes when the open composer starts over with another text in the same
   * slot: the old one is then kept, as if the composer had been closed.
   */
  session?: unknown;
  /**
   * Whether something that `isEmpty` does not count (the sender, a removed
   * recipient) was changed since the composer opened: a draft that loads late
   * does not replace that either.
   */
  touched?: () => boolean;
  /** Debounce before writing, in ms. */
  /**
   * Say where the text is however the composer goes away (the browser's Back),
   * not only when its Close button was used.
   */
  announce?: boolean;
  debounceMs?: number;
  /** Idle time before publishing to JMAP, in ms. */
  publishIdleMs?: number;
}

/** A message on its way out. Its draft stays until it is really sent. */
export interface DraftHold {
  /** The message was sent: delete its draft unless a newer one took the slot. */
  deleteIfUnchanged(): Promise<void>;
  /** The server's draft that the request names (its text goes with it). */
  draft(): Promise<SentDraft | undefined>;
  /** The message came back (Undo, or a failed send): its composer owns the slot. */
  release(): void;
}

/** Said when a text could be kept nowhere: its composer must stay open. */
const NOT_KEPT =
  "This text could not be saved. Keep this window open, or copy the text.";
const TAB_ONLY =
  "The draft could not be saved: its text is in this browser tab only.";
const NEWER = {
  kind: "info",
  message: "This draft was changed somewhere else.",
  description: "The newer text is in Drafts.",
} as const;
const NOT_DISCARDED = "Couldn't discard this draft. Try again.";

function draftOf(contextKey: string, values: DraftValues, at: number): Draft {
  return {
    id: "",
    contextKey,
    fromAddress: values.fromAddress ?? null,
    toAddress: values.to ?? null,
    cc: values.cc ?? null,
    subject: values.subject ?? null,
    bodyHtml: values.bodyHtml ?? null,
    bodyText: values.bodyText ?? null,
    replyToEmailId: values.replyToEmailId ?? null,
    updatedAt: at,
  };
}

/** Whether a composer shows the server's draft as it is there. */
function showsDraft(values: DraftValues, draft: Draft): boolean {
  const same = (a?: string | null, b?: string | null) =>
    (a || "") === (b || "");
  return (
    // A draft without a sender gets the default one.
    (!draft.fromAddress ||
      values.fromAddress?.toLowerCase() === draft.fromAddress) &&
    same(values.to, draft.toAddress) &&
    sameCc(values.cc, draft.cc) &&
    same(values.subject, draft.subject) &&
    same(values.bodyHtml, draft.bodyHtml)
  );
}

/**
 * Autosaves a compose/reply draft to the server, debounced, and restores it
 * when the composer reopens. "Restore on reopen": closing keeps the draft
 * (a final flush runs on close); sending or clearing all fields removes it.
 *
 * What the server has not confirmed is also kept in this tab, and wins when
 * the composer opens again (src/lib/draft-copy.ts). Two texts never share a
 * slot (src/lib/unsent-text.ts).
 */
export function useDraftAutosave({
  contextKey,
  enabled,
  values,
  isEmpty,
  onRestore,
  restore,
  text: given,
  session,
  touched,
  announce = false,
  debounceMs = 1500,
  publishIdleMs = PUBLISH_IDLE_MS,
}: UseDraftAutosaveOptions) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const publishTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<DraftStatus>("idle");
  // Latest render values/flags, read inside async + cleanup callbacks so they
  // never operate on stale closure state.
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const isEmptyRef = useRef(isEmpty);
  isEmptyRef.current = isEmpty;
  const onRestoreRef = useRef(onRestore);
  onRestoreRef.current = onRestore;
  const touchedRef = useRef(touched);
  touchedRef.current = touched;
  const announceRef = useRef(announce);
  announceRef.current = announce;
  const owner = useCopyOwner();

  // The text of this opening. It belongs to who opened the composer, also when
  // somebody else signs in while it is open.
  const textRef = useRef<UnsentText>({ owner, slot: contextKey, known: [] });
  textRef.current.owner ??= owner;
  // Names this opening in the slot's queue.
  const meRef = useRef(Symbol());
  // Set by clear() (on send) so the close-flush doesn't re-create the draft.
  const clearedRef = useRef(false);
  // Whether this composer had content since it opened: only then is there
  // something of it to drop when it is emptied or sent.
  const hadContentRef = useRef(false);
  if (enabled && !isEmpty) hadContentRef.current = true;
  // Set by closeAndKeep(), for the close that comes next.
  const tellRef = useRef<((saved: boolean) => void) | null>(null);

  /** The server has this text already. */
  const isSaved = () => {
    const { base, saving } = textRef.current;
    return !!base && !saving && showsDraft(valuesRef.current, base);
  };

  /** Keeps the text in the tab. False when it is not safe there or on the server. */
  function keep(): boolean {
    if (isEmptyRef.current) {
      if (hadContentRef.current) dropFromTab(textRef.current);
      return true;
    }
    return isSaved() || keepInTab(textRef.current, valuesRef.current);
  }

  /** Saves the latest values; resolves to whether they are still the newest. */
  function save(): Promise<boolean> {
    const values = valuesRef.current;
    const startedAt = Date.now();
    const text = textRef.current;
    return saveText(text, values, meRef.current).then((newest) => {
      if (!newest) return false;
      // While a message from this slot is on its way, the copy stays: the
      // server's draft goes when the message is sent.
      if (text.key || readSending(text.owner, text.slot).length) return true;
      // An older copy is left when a longer text did not fit in storage.
      const copy = readCopy(text.owner, text.slot);
      if (copy && (sameValues(copy.values, values) || copy.at < startedAt))
        dropCopy(text.owner, text.slot);
      return true;
    });
  }

  /** Whether the server can have a draft of this text. */
  const mayHaveDraft = () => {
    const { base, known, saving } = textRef.current;
    if (saving) return true;
    return base !== null && (!!base || known.length > 0);
  };
  const deleteOwn = () => deleteText(textRef.current, meRef.current);

  // Open: optionally restore, and reset the per-open flags.
  useEffect(() => {
    if (!enabled) return;
    clearedRef.current = false;
    hadContentRef.current = !isEmptyRef.current;
    tellRef.current = null;
    meRef.current = Symbol();
    setStatus("idle");
    let cancelled = false;
    const text: UnsentText = given ?? { owner, slot: contextKey, known: [] };
    textRef.current = text;
    const context = `send:${contextKey}`;
    if (given) {
      // Its own key or a new one, never that of another text.
      if (given.key) resumeSend(context, given.key);
      else forgetSendKey(context);
      return;
    }
    if (restore) {
      const [interrupted, ...others] = readInterrupted(owner, contextKey);
      const copy = readCopy(owner, contextKey);
      const kept = interrupted ?? copy;
      if (kept) {
        text.known = kept.known ?? [];
        text.key = interrupted?.key;
        if (text.key) resumeSend(context, text.key);
        // One text at a time: two can be for different people.
        for (const { key, values, known = [] } of others)
          void keepAsDraft({ owner, slot: contextKey, known, key }, values);
        if (interrupted && copy) {
          dropCopy(owner, contextKey);
          if (!sameValues(copy.values, interrupted.values))
            void keepAsDraft(
              { owner, slot: contextKey, known: copy.known ?? [] },
              copy.values,
            );
        }
        // The server never confirmed it, so it wins over the server's draft.
        const draft = draftOf(contextKey, kept.values, kept.at);
        if (text.key) onRestoreRef.current(draft, MAYBE_SENT);
        else onRestoreRef.current(draft);
        return;
      }
    }
    if (isTaken(text)) {
      text.slot = ownSlot();
      text.base = null;
      return;
    }
    if (!restore) return;
    drafts
      .get(owner, contextKey)
      .then((draft) => {
        if (cancelled) return;
        // It came late: what was typed meanwhile stays, and gets a slot of its
        // own when it is saved.
        const late = !isEmptyRef.current || touchedRef.current?.();
        if (!draft) text.base ??= null;
        else if (!late && text.base === undefined) {
          text.base = draft;
          text.known = [textId(draft)];
          setStatus("saved");
          onRestoreRef.current(draft);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, contextKey, restore, session]);

  // Debounced autosave whenever the fields change.
  useEffect(() => {
    if (!enabled) return;
    if (timer.current) clearTimeout(timer.current);
    // Still editing: the idle publish waits for the next save.
    if (publishTimer.current) clearTimeout(publishTimer.current);
    timer.current = setTimeout(() => {
      if (clearedRef.current) return;
      if (isSaved()) return setStatus("saved");
      keep();
      if (isEmptyRef.current) {
        // Nothing meaningful left — drop any draft we'd previously saved.
        if (hadContentRef.current && mayHaveDraft())
          deleteOwn().catch(() => {});
        setStatus("idle");
        return;
      }
      setStatus("saving");
      const text = textRef.current;
      save()
        .then((newest) => {
          if (!newest) return;
          if (!clearedRef.current) setStatus("saved");
          // Publish once the user has stopped editing for a while.
          if (publishTimer.current) clearTimeout(publishTimer.current);
          publishTimer.current = setTimeout(() => {
            if (clearedRef.current || isEmptyRef.current) return;
            if (!hasSignedOut(text.owner)) publishText(text);
          }, publishIdleMs);
        })
        .catch(() => setStatus("error"));
    }, debounceMs);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    isEmpty,
    contextKey,
    values.fromAddress,
    values.to,
    JSON.stringify(values.cc),
    values.subject,
    values.bodyHtml,
    values.bodyText,
    values.replyToEmailId,
  ]);

  // Close (enabled → false) or surface change: flush the latest state so the
  // last edits aren't lost, and KEEP the draft. If everything's empty, remove
  // any stale row instead. Skipped when clear() already ran (post-send).
  useEffect(() => {
    if (!enabled) return;
    const text = textRef.current;
    // The page goes away: keep what the debounce has not written yet.
    const keepNow = () => {
      if (!clearedRef.current) keep();
    };
    window.addEventListener("pagehide", keepNow);
    const unregister = registerComposer({ keepNow });
    return () => {
      unregister();
      window.removeEventListener("pagehide", keepNow);
      if (timer.current) clearTimeout(timer.current);
      if (publishTimer.current) clearTimeout(publishTimer.current);
      if (clearedRef.current) return;
      const inTab = keep();
      const tell =
        tellRef.current ??
        // Opening the same composer again shows the slot's text, not this one.
        (text.slot === contextKey && !announceRef.current
          ? undefined
          : (saved: boolean) =>
              tellWhere(saved ? "server" : inTab ? "tab" : "nowhere"));
      if (isEmptyRef.current) {
        if (hadContentRef.current && mayHaveDraft())
          deleteOwn().catch(() => {});
      } else if (isSaved() && !tell) {
        if (!text.key) dropFromTab(text);
        publishText(text);
      } else if (isSaved()) {
        // Said only when the server has it now: another tab can have sent or
        // discarded the draft.
        const copied = keepInTab(text, valuesRef.current);
        void confirmText(text, valuesRef.current, meRef.current)
          .then(
            (found) => {
              if (hasSignedOut(text.owner)) return;
              if (!text.key) dropFromTab(text);
              if (found === "newer") return showToast(NEWER);
              tell?.(true);
              publishText(text);
            },
            () => {
              if (hasSignedOut(text.owner)) return;
              if (copied) tell?.(false);
              else tellWhere("nowhere");
            },
          )
          .then(dispatchDraftsChanged);
      } else {
        // Save the last edits, then publish them to JMAP.
        save().then(
          (newest) => {
            if (!newest || hasSignedOut(text.owner)) return;
            tell?.(true);
            publishText(text);
          },
          () => {
            if (!hasSignedOut(text.owner)) tell?.(false);
          },
        );
      }
      // Lists of drafts load again on every close, once the last save or
      // delete is over: the draft can be gone already.
      void settled(text.slot).then(dispatchDraftsChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, contextKey, session]);

  /** Delete the draft and suppress the close-flush. Call after a send. */
  function clear(): Promise<void> {
    if (timer.current) clearTimeout(timer.current);
    if (publishTimer.current) clearTimeout(publishTimer.current);
    clearedRef.current = true;
    const text = textRef.current;
    const drop = () => {
      if (hadContentRef.current) dropFromTab(text);
    };
    if (!mayHaveDraft()) {
      drop();
      return Promise.resolve();
    }
    return deleteOwn().then(() => {
      drop();
      dispatchDraftsChanged();
    });
  }

  /**
   * Send was pressed and the message waits out its undo window. It is kept
   * under its key, autosaving stops, and closing saves nothing more. The saved
   * draft stays until the message is sent, so that reloading the tab during
   * the delay doesn't lose it.
   */
  function holdForSend(
    key: string,
    opts: {
      /** False when the message is not this text (a template). */
      record?: boolean;
      /** Bring the server's draft up to date first. */
      save?: boolean;
      /** The key of the last request, when the message needs several. */
      lastKey?: string;
    } = {},
  ): DraftHold {
    if (timer.current) clearTimeout(timer.current);
    if (publishTimer.current) clearTimeout(publishTimer.current);
    clearedRef.current = true;
    const text = textRef.current;
    if (opts.save) save().catch(() => {});
    // From here on it is kept under its key only: it must not come back in a
    // new composer.
    if (hadContentRef.current && text.key !== key) dropFromTab(text);
    if (opts.record !== false)
      keepInTab({ ...text, key }, valuesRef.current, opts.lastKey ?? key);
    const release = holdSlot(text.slot);
    // Lists show it no more.
    void settled(text.slot).then(dispatchDraftsChanged);
    return {
      release,
      draft: () => sentDraft(text),
      async deleteIfUnchanged() {
        try {
          await deleteText(text);
          dispatchDraftsChanged();
        } catch {
          // The draft stays; the user can discard it.
        } finally {
          release();
        }
      },
    };
  }

  /**
   * Closes the composer and says where its text is. When it could be kept
   * nowhere, the composer stays open and `problem` is shown in it.
   */
  function closeAndKeep(ui: {
    close: () => void;
    problem: (text: string) => void;
    /** Attachments, which no draft keeps. */
    files: number;
  }): void {
    const tell = (saved: boolean) =>
      showToast({
        kind: saved ? "info" : "error",
        message: saved ? "Draft saved." : TAB_ONLY,
        ...(ui.files > 0 ? { description: "Attachments are not kept." } : {}),
      });
    if (keep()) {
      tellRef.current = tell;
      ui.close();
      return;
    }
    // Only the server can keep it: the composer closes once it has.
    save().then(
      () => {
        if (clearedRef.current) return;
        closeAndKeep(ui);
      },
      () => {
        if (!hasSignedOut(textRef.current.owner)) ui.problem(NOT_KEPT);
      },
    );
  }

  /**
   * The text goes on in another composer, which opens with what this returns:
   * closing this one saves nothing. Undefined when nothing is written yet.
   */
  function handOff(): UnsentText | undefined {
    if (isEmptyRef.current) return undefined;
    if (timer.current) clearTimeout(timer.current);
    if (publishTimer.current) clearTimeout(publishTimer.current);
    keep();
    clearedRef.current = true;
    return textRef.current;
  }

  /** Deletes the draft, then closes the composer. It stays open on a failure. */
  function discard(ui: {
    close: () => void;
    problem: (text: string) => void;
  }): void {
    const nothingSaved = !mayHaveDraft();
    const done = clear();
    if (nothingSaved) return ui.close();
    done.then(ui.close, () => {
      clearedRef.current = false;
      if (!hasSignedOut(textRef.current.owner)) ui.problem(NOT_DISCARDED);
    });
  }

  return { clear, holdForSend, closeAndKeep, handOff, discard, status };
}
