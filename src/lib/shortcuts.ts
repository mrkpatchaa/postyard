/**
 * Keyboard shortcuts for the default layout. SHORTCUT_GROUPS is what the
 * "?" sheet lists; the handlers live in PortalShell (app-wide keys and "g"
 * chords) and InboxPage (triage keys), so keep this list in step with them.
 */

export interface ShortcutDef {
  keys: string[];
  label: string;
}

export interface ShortcutGroup {
  title: string;
  items: ShortcutDef[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "Move around",
    items: [
      { keys: ["j"], label: "Next conversation" },
      { keys: ["k"], label: "Previous conversation" },
      { keys: ["Enter or o"], label: "Open conversation" },
      { keys: ["Esc"], label: "Close conversation / clear selection" },
      { keys: ["u"], label: "Back to the list" },
      { keys: ["/"], label: "Search mail" },
      { keys: ["⌘", "K"], label: "Search people and run commands" },
    ],
  },
  {
    title: "Act on a conversation",
    items: [
      { keys: ["e"], label: "Archive (or move back to inbox)" },
      { keys: ["b"], label: "Snooze…" },
      { keys: ["s"], label: "Star / unstar" },
      { keys: ["p"], label: "Pin / unpin" },
      { keys: ["#"], label: "Move to Trash" },
      { keys: ["⇧", "I"], label: "Mark as read" },
      { keys: ["r"], label: "Reply" },
      { keys: ["x"], label: "Select" },
      { keys: ["z"], label: "Undo last action" },
    ],
  },
  {
    title: "Go to",
    items: [
      { keys: ["c"], label: "New message" },
      { keys: ["g", "i"], label: "Inbox" },
      { keys: ["g", "s"], label: "Starred" },
      { keys: ["g", "b"], label: "Snoozed" },
      { keys: ["g", "t"], label: "Sent" },
      { keys: ["g", "d"], label: "Drafts" },
      { keys: ["g", "a"], label: "Archive" },
      { keys: ["g", "q"], label: "Sequenced" },
      { keys: ["?"], label: "Show this list" },
    ],
  },
];

/**
 * The "g" go-to chord, shared by the shell (which owns it) and the inbox's
 * triage keys. While a chord is pending, the next key belongs to the
 * shell's navigation: the inbox ignores it whichever listener runs first.
 */
let goChordUntil = 0;
export const goChord = {
  start(): void {
    goChordUntil = Date.now() + 1200;
  },
  pending(): boolean {
    return Date.now() < goChordUntil;
  },
  end(): void {
    goChordUntil = 0;
  },
};

/** A letter, digit or sign on its own: the shortcuts that can be turned off. */
export function isSingleKey(e: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  return e.key.length === 1 && e.key !== " ";
}

/** "Archive (E)", or "Archive" when the key is not on offer. */
export function withKey(label: string, key: string | undefined): string {
  return key ? `${label} (${key})` : label;
}

/** True when Enter or Space already presses the control that has the focus. */
export function pressesControl(e: {
  key: string;
  target: EventTarget | null;
}): boolean {
  if (e.key !== "Enter" && e.key !== " ") return false;
  return (
    e.target instanceof Element &&
    !!e.target.closest(
      'button,a[href],input,summary,[role="button"],[role="link"],[role="menuitem"]',
    )
  );
}

/** True when a key event comes from somewhere the user is typing. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) {
    return !["checkbox", "button", "submit"].includes(target.type);
  }
  return (
    target.isContentEditable ||
    !!target.closest("textarea,select,[contenteditable='true']")
  );
}

/** A dialog, sheet or menu that is open. */
const WINDOWS = ["dialog", "alertdialog", "menu"]
  .map((role) => `[role="${role}"]:not([data-state="closed"])`)
  .join(",");

export function windowOpen(): boolean {
  return !!document.querySelector(WINDOWS);
}

/**
 * True when the mail lists leave a key alone: something else used it, the
 * user is typing or is in an inline reply or the agent panel, or a window is
 * open. Also a window that leaves the page usable, such as a new message.
 */
export function mailKeysOff(e: KeyboardEvent): boolean {
  return (
    e.defaultPrevented ||
    e.isComposing ||
    isTypingTarget(e.target) ||
    (e.target instanceof Element &&
      !!e.target.closest("[data-agent-panel],[data-inline-reply]")) ||
    windowOpen()
  );
}

/**
 * The key of the list row that holds the focus, or null. Each mail list puts
 * `data-key` on its rows.
 */
export function focusedRowKey(): string | null {
  return (
    document.activeElement?.closest<HTMLElement>("[data-key]")?.dataset.key ??
    null
  );
}

/**
 * What a key in a mail list acts on: the row that has the focus, else the
 * open conversation. `all` is for the actions that take several: the checked
 * rows, when the focused row is one of them or when there is neither a
 * focused row nor an open conversation. A row that was only used before is
 * never a target.
 */
export function keyTargets<T>(
  rows: T[],
  keyOf: (row: NoInfer<T>) => string,
  open: T | null,
  checked: T[] = [],
): { one: T | null; all: T[] } {
  const key = focusedRowKey();
  if (key === null) return { one: open, all: open ? [open] : checked };
  const row = rows.find((it) => keyOf(it) === key) ?? null;
  if (!row) return { one: null, all: [] };
  const inChecked = checked.some((it) => keyOf(it) === key);
  return { one: row, all: inChecked ? checked : [row] };
}

/**
 * Puts the focus on a list row: on the button in it that opens it
 * (`data-open-row`), or on the row itself.
 */
export function focusRow(key: string): void {
  const row = [...document.querySelectorAll<HTMLElement>("[data-key]")].find(
    (el) => el.dataset.key === key,
  );
  if (!row) return;
  const target = row.querySelector<HTMLElement>("[data-open-row]") ?? row;
  target.focus({ preventScroll: true });
  row.scrollIntoView?.({ block: "nearest" });
}

/**
 * Call it before a key acts on list rows. When the row that has the focus
 * leaves the list, the row that takes its place gets the focus, so that the
 * next key has a visible target.
 */
export function keepRowFocus(rows: string[], leaving: string[]): void {
  const key = focusedRowKey();
  if (key === null) return;
  const stays = (k: string) => !leaving.includes(k);
  const at = rows.indexOf(key);
  const next =
    rows.slice(at + 1).find(stays) ??
    rows.slice(0, Math.max(0, at)).reverse().find(stays);
  requestAnimationFrame(() => {
    if (next && document.activeElement === document.body) focusRow(next);
  });
}

/**
 * True when a key event should be left alone by single-key shortcuts:
 * typing in a field or editor, a modifier is held, a menu or dialog has
 * focus, or the agent panel lies over the page.
 */
export function shouldIgnoreKey(e: KeyboardEvent): boolean {
  if (e.defaultPrevented) return true;
  if (e.metaKey || e.ctrlKey || e.altKey) return true;
  if (document.querySelector('[data-agent-panel][role="dialog"]')) return true;
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (isTypingTarget(t)) return true;
  if (t.closest('[role="menu"],[role="dialog"],[role="listbox"]')) return true;
  return false;
}
