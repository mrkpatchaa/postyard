import { useMemo, useSyncExternalStore } from "react";
import { fetchCaseCounts, type CaseCounts } from "@/lib/api";
import { onInboxRefresh } from "@/lib/inbox-events";

/**
 * The case counts of every inbox with cases on (docs/cases.md), shared by
 * the navigation, the Cases page and the labels on messages: one request,
 * however many components ask. Refreshed on new mail, when the window gets
 * focus, every minute, and by `refreshCaseCounts` after the user's own
 * changes.
 */
const REFRESH_MS = 60_000;

interface CaseCountsState {
  inboxes: CaseCounts[];
  /** False until the first answer: "no inbox" is not known before. */
  loaded: boolean;
}

const EMPTY: CaseCountsState = { inboxes: [], loaded: false };

let state: CaseCountsState = EMPTY;
let loading = false;
let stale = false;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

async function load(): Promise<void> {
  loading = true;
  try {
    do {
      stale = false;
      const result = await fetchCaseCounts();
      state = { inboxes: result.inboxes, loaded: true };
      for (const listener of listeners) listener();
    } while (stale);
  } catch {
    // Keep what is shown: a failed refresh must not take the page link away.
  } finally {
    loading = false;
  }
}

/** Read the counts again: after a change to a case or to an inbox's setting. */
export function refreshCaseCounts(): void {
  // Nobody shows them: the next one to look reads them.
  if (listeners.size === 0) return;
  // A request already on its way may have been answered before the change.
  if (loading) stale = true;
  else void load();
}

function start(): () => void {
  const offRefresh = onInboxRefresh(refreshCaseCounts);
  window.addEventListener("focus", refreshCaseCounts);
  const timer = setInterval(refreshCaseCounts, REFRESH_MS);
  refreshCaseCounts();
  return () => {
    offRefresh();
    window.removeEventListener("focus", refreshCaseCounts);
    clearInterval(timer);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) stop = start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop?.();
      stop = null;
      // Nobody is looking (signed out): the next user starts from nothing.
      state = EMPTY;
    }
  };
}

const snapshot = () => state;

/** The counts, and whether the server has answered yet. */
export function useCaseCountsState(): CaseCountsState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** One entry per inbox with cases on that the user can open. */
export function useCaseCounts(): CaseCounts[] {
  return useCaseCountsState().inboxes;
}

/** Whether the user can open at least one inbox with cases on. */
export function useHasCases(): boolean {
  return useCaseCounts().length > 0;
}

/** The inboxes with cases on, lower-cased. */
export function useCaseInboxes(): ReadonlySet<string> {
  const list = useCaseCounts();
  return useMemo(
    () => new Set(list.map((entry) => entry.inbox.toLowerCase())),
    [list],
  );
}
