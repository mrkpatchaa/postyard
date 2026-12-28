import { showToast } from "@/lib/toast";
import { serverErrorMessage } from "@/lib/error-message";
import { isOtherSignIn } from "@/lib/page-user";
import { thisSignIn } from "@/lib/draft-copy";

/**
 * Gmail-style Undo Send: hold a send in the browser for a few seconds with
 * an Undo button, then really send it. The delay is the account setting
 * `layoutSettings.common.undoSendSeconds` (0 turns it off).
 *
 * While a send is held, closing the tab would lose it, so a beforeunload
 * prompt is armed until it goes out. Callers keep their draft autosaved, so
 * an undone send reopens with its content.
 *
 * A send belongs to the sign-in it was pressed under. Once that is over, it is
 * not made: `endHolds` puts it back, and signing out in this tab drops it.
 */
export const UNDO_SEND_CHOICES = [0, 5, 10, 20, 30] as const;
export const DEFAULT_UNDO_SEND_SECONDS = 5;

/**
 * A page that goes away (a reload, a link to another site) has its requests
 * refused by the browser while its code still runs: Chromium does so after
 * `pagehide`, Firefox after `beforeunload`, before the next page has answered.
 * That says nothing about the message, which the server may have. Such a send
 * has not failed, and must keep its key and its record for the next page.
 */
let leaving: Promise<void> | null = null;
let stay = () => {};
let stayTimer: number | undefined;
// `beforeunload` alone can also end in staying: a download, or a prompt the
// user cancels.
const LEAVE_MS = 10_000;

function leave() {
  window.clearTimeout(stayTimer);
  leaving ??= new Promise((resolve) => {
    stay = () => {
      window.clearTimeout(stayTimer);
      leaving = null;
      resolve();
    };
  });
}
function mayLeave() {
  leave();
  stayTimer = window.setTimeout(() => stay(), LEAVE_MS);
}
window.addEventListener("pagehide", leave);
// The browser can bring the page back as it was (Back, Forward).
window.addEventListener("pageshow", () => stay());

let inFlight = 0;

/**
 * Runs a send, and rejects only when it has really failed: a request refused
 * because the page goes away stays open unless the page comes back.
 */
export async function answerOf<T>(send: () => Promise<T>): Promise<T> {
  // Not kept longer than needed: it can stop the browser from bringing the
  // page back as it was.
  if (inFlight++ === 0) window.addEventListener("beforeunload", mayLeave);
  try {
    return await send();
  } catch (err) {
    if (leaving) await leaving;
    throw err;
  } finally {
    if (--inFlight === 0) window.removeEventListener("beforeunload", mayLeave);
  }
}

/** The sends that wait out their delay. */
const holds = new Set<() => void>();

/**
 * The sign-in is over, here or in another tab: what waits goes back to its
 * composer, and is kept for its author.
 */
export function endHolds(): void {
  for (const end of [...holds]) end();
}

let pending = 0;
function onBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  e.returnValue = "";
}

export function sendWithUndo(opts: {
  /** Seconds to hold the send; 0 sends at once. */
  seconds: number;
  /** Performs the real send. */
  send: () => Promise<void>;
  /** Called when the user presses Undo (reopen the composer). */
  onUndo: () => void;
  /** Called after the real send succeeds. */
  onSent?: () => void;
  /**
   * Called if the real send fails (the composer should reopen). It may
   * return a line to add to the error toast, e.g. where the message was kept.
   */
  onError?: (err: unknown) => string | void;
  label?: string;
}): void {
  const { seconds, send, onUndo, onSent, onError } = opts;
  const signIn = thisSignIn();
  const tellNotSent = (kept = false) =>
    showToast({
      kind: "error",
      message: "Message not sent",
      description:
        "You signed out, or another account signed in, before it was sent." +
        (kept
          ? " Its text stays in this browser tab until you sign in again, or until somebody signs out in this tab."
          : ""),
    });
  const run = async () => {
    try {
      await answerOf(send);
      onSent?.();
      showToast({ kind: "success", message: "Message sent" });
    } catch (err) {
      let note: string | void = undefined;
      try {
        if (!signIn.ended() || !(await signIn.hasEnded()))
          note = onError?.(err);
      } finally {
        const description = [serverErrorMessage(err), note]
          .filter(Boolean)
          .join(" ");
        if (isOtherSignIn(err)) tellNotSent(true);
        else
          showToast({
            kind: "error",
            message: "Message not sent",
            description: description || undefined,
          });
      }
    }
  };
  if (!seconds || seconds <= 0) {
    void run();
    return;
  }
  let cancelled = false;
  // Once the timer fires the send has started: a late Undo click must not
  // release the tab guard a second time or reopen a message being sent.
  let fired = false;
  pending++;
  if (pending === 1) window.addEventListener("beforeunload", onBeforeUnload);
  const release = () => {
    holds.delete(end);
    pending = Math.max(0, pending - 1);
    if (pending === 0)
      window.removeEventListener("beforeunload", onBeforeUnload);
  };
  const timer = window.setTimeout(() => {
    fired = true;
    release();
    if (cancelled) return;
    if (!signIn.ended()) void run();
    else void signIn.hasEnded().then((over) => (over ? tellNotSent() : run()));
  }, seconds * 1000);
  /** Back to its composer. False when it was sent or came back already. */
  const comeBack = (): boolean => {
    if (fired || cancelled) return false;
    cancelled = true;
    window.clearTimeout(timer);
    release();
    if (!signIn.ended()) onUndo();
    else
      void signIn.hasEnded().then((over) => (over ? tellNotSent() : onUndo()));
    return true;
  };
  function end() {
    if (!signIn.ended() && comeBack()) tellNotSent(true);
  }
  holds.add(end);
  showToast({
    kind: "info",
    message: opts.label ?? "Sending…",
    durationMs: seconds * 1000,
    action: {
      label: "Undo",
      onClick: (dismiss) => {
        dismiss();
        comeBack();
      },
    },
  });
}
