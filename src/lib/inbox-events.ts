/**
 * Fired to ask the inbox people-list to refetch immediately — e.g. after a
 * WebMCP action saves a reply draft or a sequence enrollment completes, so the
 * new row shows up in the Drafts / Sequenced view without waiting for a manual
 * refresh (navigating to an already-active filter otherwise wouldn't refetch).
 *
 * Same zero-dependency custom-event pattern as lib/email-events.ts.
 */

export const INBOX_REFRESH_EVENT = "postyard:inbox-refresh";

export function dispatchInboxRefresh(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(INBOX_REFRESH_EVENT));
}

const DRAFTS_CHANGED_EVENT = "postyard:drafts-changed";

/** A composer closed and its draft was saved, or a draft was deleted. */
export function dispatchDraftsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DRAFTS_CHANGED_EVENT));
}

export function onDraftsChanged(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = () => handler();
  window.addEventListener(DRAFTS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(DRAFTS_CHANGED_EVENT, listener);
}

export function onInboxRefresh(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = () => handler();
  window.addEventListener(INBOX_REFRESH_EVENT, listener);
  return () => window.removeEventListener(INBOX_REFRESH_EVENT, listener);
}
