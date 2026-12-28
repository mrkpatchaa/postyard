import { useCallback, useEffect, useRef, useState } from "react";
import { onDraftsChanged, onInboxRefresh } from "@/lib/inbox-events";
import {
  fetchUnsentDrafts,
  tabDrafts,
  type UnsentDraft,
} from "@/lib/unsent-drafts";
import { useCopyOwner } from "@/lib/use-copy-owner";

/**
 * The new messages the Drafts view shows above its rows, read again when a
 * composer closes or a message is sent. `show` is false outside Drafts and
 * while it is searched: drafts are not part of the search.
 */
export function useUnsentDrafts(show: boolean, inbox?: string) {
  const [drafts, setDrafts] = useState<UnsentDraft[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(show);
  const req = useRef(0);
  const owner = useCopyOwner();
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  const reload = useCallback(() => {
    const id = ++req.current;
    fetchUnsentDrafts(ownerRef.current, inbox)
      .then((list) => {
        if (id !== req.current) return;
        setDrafts(list);
        setError(false);
      })
      .catch(() => {
        if (id !== req.current) return;
        setDrafts(tabDrafts(ownerRef.current, inbox));
        setError(true);
      })
      .finally(() => {
        if (id === req.current) setLoading(false);
      });
  }, [inbox]);

  useEffect(() => {
    req.current++;
    setDrafts([]);
    setError(false);
    setLoading(show);
    if (!show) return;
    reload();
    const offs = [onDraftsChanged(reload), onInboxRefresh(reload)];
    return () => offs.forEach((off) => off());
  }, [show, reload]);

  return {
    drafts,
    error,
    reload,
    /** Nothing to show, for sure: an empty list may say that it is empty. */
    empty: !loading && !error && drafts.length === 0,
  };
}
