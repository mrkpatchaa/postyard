import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Email } from "@/lib/api";
import { messageDomId } from "@/lib/message-link";
import { mergeTimeline, messageKey, type Timeline } from "@/lib/timeline";

/** How far back a link to one message is followed. */
const MAX_LINK_PAGES = 20;

const NO_EMAILS: Email[] = [];

type FetchPage<P> = (cursor?: string) => Promise<P>;
export type OlderState = "idle" | "loading" | "error";

/** The topmost message on screen and where it is, to put it back there. */
function readingPosition(emails: Email[]) {
  let first: { el: HTMLElement; scroller: HTMLElement; top: number } | null =
    null;
  let scroller: HTMLElement | null = null;
  for (const email of emails) {
    const el = document.getElementById(messageDomId(email.id));
    if (!el) continue;
    if (!scroller) {
      scroller = el.parentElement;
      while (
        scroller &&
        !/auto|scroll/.test(getComputedStyle(scroller).overflowY)
      )
        scroller = scroller.parentElement;
      if (!scroller) return null;
    }
    const { top, bottom } = el.getBoundingClientRect();
    if (bottom <= scroller.getBoundingClientRect().top) continue;
    if (!first || top < first.top) first = { el, scroller, top };
  }
  return first;
}

/**
 * The loaded messages of the open conversation: a first page that is read again
 * when something changes, and older pages on request.
 *
 * Answers can cross. The newest first page wins; whatever was asked before a
 * `reset` (another conversation), a replaced first page or an unmount is
 * dropped; and one older load runs at a time.
 */
export function useTimeline<P extends Timeline>({
  findId,
  onOlder,
}: {
  /** A linked message: load older pages until it is there, then show them. */
  findId?: string | null;
  /** Older pages that are now shown. */
  onOlder?: (pages: P[]) => void;
}) {
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [olderState, setOlderState] = useState<OlderState>("idle");
  // What `timeline` is about to be: an answer can't wait for a render.
  const current = useRef<Timeline | null>(null);
  const fetchPage = useRef<FetchPage<P> | null>(null);
  const requests = useRef(0);
  /** First pages up to this request are out of date. */
  const settled = useRef(0);
  /** Changes when a running older load no longer fits what is shown. */
  const epoch = useRef(0);
  const loadingOlder = useRef(false);
  const replaceNext = useRef(false);
  const searchedFor = useRef<string | null>(null);
  /** Messages removed here, with the last request sent before that. */
  const removed = useRef(new Map<string, number>());
  const position = useRef<ReturnType<typeof readingPosition>>(null);
  const onOlderRef = useRef(onOlder);
  onOlderRef.current = onOlder;

  const show = useCallback((next: Timeline | null) => {
    current.current = next;
    setTimeline(next);
  }, []);

  const dropOlder = useCallback(() => {
    epoch.current++;
    loadingOlder.current = false;
    searchedFor.current = null;
    setOlderState("idle");
  }, []);

  /** An answer sent before a message was removed here may still have it. */
  const withoutRemoved = (page: P, request: number): Timeline => ({
    ...page,
    emails: page.emails.filter(
      (e) => (removed.current.get(messageKey(e)) ?? 0) < request,
    ),
  });

  /** Another conversation: forget this one and every answer on its way. */
  const reset = useCallback(() => {
    settled.current = requests.current;
    removed.current.clear();
    dropOlder();
    show(null);
  }, [dropOlder, show]);

  /**
   * Load the first page, or read it again: older messages stay. `replace` is
   * for a change of what the conversation covers. Null: the answer was dropped.
   */
  const loadFirst = useCallback(
    async (fetch: FetchPage<P>, opts?: { replace?: boolean }) => {
      if (opts?.replace) {
        settled.current = requests.current;
        replaceNext.current = true;
      }
      const request = ++requests.current;
      let page: P;
      try {
        page = await fetch();
      } catch (e) {
        if (request <= settled.current) return null;
        throw e;
      }
      if (request <= settled.current) return null;
      settled.current = request;
      const before = replaceNext.current ? null : current.current;
      replaceNext.current = false;
      fetchPage.current = fetch;
      const next = mergeTimeline(
        before ?? { emails: [] },
        withoutRemoved(page, request),
        { refresh: true },
      );
      // Nothing of what was shown is left: an older page would not join up.
      const shown = new Set(before?.emails.map(messageKey));
      if (!next.emails.some((e) => shown.has(messageKey(e)))) dropOlder();
      show(next);
      return page;
    },
    [dropOlder, show],
  );

  const loadOlder = useCallback(
    async (untilId?: string) => {
      let cursor = current.current?.nextCursor;
      const fetch = fetchPage.current;
      if (loadingOlder.current || !cursor || !fetch) return;
      loadingOlder.current = true;
      const started = epoch.current;
      const request = ++requests.current;
      const notify = onOlderRef.current;
      setOlderState("loading");
      try {
        const pages: P[] = [];
        let found = false;
        const most = untilId ? MAX_LINK_PAGES : 1;
        while (cursor && !found && pages.length < most) {
          const page: P = await fetch(cursor);
          if (epoch.current !== started) return;
          pages.push(page);
          cursor = page.nextCursor;
          found = !untilId || page.emails.some((e) => e.id === untilId);
        }
        // A linked message that isn't there: stay on the newest ones.
        if (found && current.current) {
          position.current = readingPosition(current.current.emails);
          show(
            pages.reduce<Timeline>(
              (all, page) => mergeTimeline(all, withoutRemoved(page, request)),
              current.current,
            ),
          );
          notify?.(pages);
        }
        setOlderState("idle");
      } catch {
        if (epoch.current === started) setOlderState("error");
      } finally {
        if (epoch.current === started) loadingOlder.current = false;
      }
    },
    [show],
  );

  /** Change the loaded messages here; the ones left out are gone. */
  const setEmails = useCallback(
    (change: (prev: Email[]) => Email[]) => {
      if (!current.current) return;
      const emails = change(current.current.emails);
      const left = new Set(emails.map(messageKey));
      for (const e of current.current.emails)
        if (!left.has(messageKey(e)))
          removed.current.set(messageKey(e), requests.current);
      show({ ...current.current, emails });
    },
    [show],
  );

  // Older messages may come in above: keep the one being read where it was.
  useLayoutEffect(() => {
    const was = position.current;
    position.current = null;
    if (!was?.el.isConnected) return;
    const moved = was.el.getBoundingClientRect().top - was.top;
    if (moved !== 0) was.scroller.scrollBy({ top: moved, behavior: "instant" });
  }, [timeline]);

  useEffect(() => {
    if (!findId || !timeline?.nextCursor || olderState === "loading") return;
    if (searchedFor.current === findId) return;
    if (timeline.emails.some((e) => e.id === findId)) return;
    searchedFor.current = findId;
    void loadOlder(findId);
  }, [findId, timeline, olderState, loadOlder]);

  // Pages that arrive after the conversation is closed were never shown.
  useEffect(
    () => () => {
      settled.current = requests.current;
      dropOlder();
    },
    [dropOlder],
  );

  return {
    /** Newest first; empty until the first page is there. */
    emails: timeline?.emails ?? NO_EMAILS,
    loaded: timeline !== null,
    hasOlder: !!timeline?.nextCursor,
    olderState,
    reset,
    loadFirst,
    loadOlder,
    setEmails,
  };
}
