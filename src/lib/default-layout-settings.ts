import { useCallback, useRef, type RefObject } from "react";
import { useLayoutSettings, usePreferences } from "@/lib/preferences";
import { type InboxSort, type InboxSortSpec } from "@/lib/api";

/**
 * View settings of the default layout, saved to the account
 * (`layoutSettings.default`) so they follow the user to every device.
 */
export interface DefaultLayoutSettings extends Record<string, unknown> {
  /** The portal rail is collapsed to icons. */
  railCollapsed: boolean;
  /** Width of the conversation list in List view, in px. */
  listWidth: number;
  /** Inbox sort key and direction. */
  inboxSort: InboxSortSpec;
}

export const DEFAULT_LIST_WIDTH = 384;
export const MIN_LIST_WIDTH = 56;
export const MAX_LIST_WIDTH = 640;

export const DEFAULT_LAYOUT_DEFAULTS: DefaultLayoutSettings = {
  railCollapsed: false,
  listWidth: DEFAULT_LIST_WIDTH,
  inboxSort: { key: "recency", direction: "desc" },
};

const SORT_KEYS: InboxSort[] = ["recency", "unread", "inbox", "attachments"];

/** Validate a saved `{key, direction}` sort. */
export function parseInboxSort(v: unknown): InboxSortSpec | null {
  if (
    v &&
    typeof v === "object" &&
    SORT_KEYS.includes((v as InboxSortSpec).key) &&
    ((v as InboxSortSpec).direction === "asc" ||
      (v as InboxSortSpec).direction === "desc")
  ) {
    return {
      key: (v as InboxSortSpec).key,
      direction: (v as InboxSortSpec).direction,
    };
  }
  return null;
}

export function clampListWidth(n: unknown): number {
  const w = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(w)) return DEFAULT_LIST_WIDTH;
  return Math.min(MAX_LIST_WIDTH, Math.max(MIN_LIST_WIDTH, Math.round(w)));
}

/** The default layout's account-saved view settings. */
export function useDefaultLayoutSettings() {
  return useLayoutSettings<DefaultLayoutSettings>(
    "default",
    DEFAULT_LAYOUT_DEFAULTS,
  );
}

/**
 * Settings every layout shares (`layoutSettings.common`): the Undo Send
 * delay, whether chat bubbles hide signatures, and single-letter shortcuts.
 */
export interface CommonSettings extends Record<string, unknown> {
  undoSendSeconds: number;
  hideSignatures: boolean;
  /** Off: a letter or sign on its own does nothing, in every layout. */
  singleLetterShortcuts: boolean;
}

export const COMMON_DEFAULTS: CommonSettings = {
  undoSendSeconds: 5,
  hideSignatures: false,
  singleLetterShortcuts: true,
};

export function useCommonSettings() {
  return useLayoutSettings<CommonSettings>("common", COMMON_DEFAULTS);
}

/**
 * Whether single-letter shortcuts are on. Off until the account's own value is
 * known: this device may not know that they were turned off.
 */
export function useSingleLettersOn(): boolean {
  const [{ singleLetterShortcuts }] = useCommonSettings();
  const { accountKnown } = usePreferences();
  return accountKnown && singleLetterShortcuts;
}

/** The same, in a ref for the key listeners. */
export function useSingleLetterShortcuts(): RefObject<boolean> {
  const current = useSingleLettersOn();
  const on = useRef(current);
  on.current = current;
  return on;
}

/**
 * For every place that shows a single-letter shortcut (`aria-keyshortcuts`,
 * tooltips, menus): gives the key back, or nothing when the letters are off.
 */
export function useKeyHint(): (key?: string) => string | undefined {
  const on = useSingleLettersOn();
  return useCallback((key) => (on ? key : undefined), [on]);
}
