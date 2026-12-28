import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  fetchConversationEmails,
  fetchPersonEmails,
  fetchStats,
  type Email,
  type GroupedItem,
  type Stats,
} from "@/lib/api";
import { onEmailSent } from "@/lib/email-events";
import { onInboxRefresh } from "@/lib/inbox-events";
import { useTimeline } from "@/hooks/useTimeline";
import { readMessageHash } from "@/lib/message-link";
import { receivedIds, type Timeline } from "@/lib/timeline";
import type { OutlookMail } from "./useOutlookMail";

/** A person's messages per page (group conversations load in full). */
const PAGE = 100;

/** Messages of one grouped row, newest first (Outlook's default order). */
export function useConversation(item: GroupedItem | null, mail: OutlookMail) {
  const { label } = mail;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const type = item?.type;
  const id = item?.id;
  const trashed = !!item?.trashedAt || mail.folder === "deleted";
  /** The conversation whose first page is on screen. */
  const [shown, setShown] = useState<string | null>(null);
  const {
    emails,
    setEmails,
    hasOlder,
    olderState,
    loadOlder,
    loadFirst,
    reset,
  } = useTimeline<Timeline>({
    findId: readMessageHash(useLocation().hash),
    onOlder: (pages) => {
      if (item?.type === "person")
        mail.ops.markShown(item, receivedIds(pages.flatMap((p) => p.emails)));
    },
  });
  // `useTimeline` drops a slow answer for the previous conversation: a reply
  // typed under one person's header must not go to another's email. This one
  // keeps such an answer from ending the new conversation's loading state.
  const reqId = useRef(0);
  const openRef = useRef("");
  openRef.current = `${type}:${id}`;

  const load = useCallback(
    async (silent = false) => {
      // Asked late (a reply that went after an undo delay): another is open.
      if (openRef.current !== `${type}:${id}`) return;
      const req = silent ? reqId.current : ++reqId.current;
      if (!type || !id) return;
      if (!silent) setLoading(true);
      try {
        const page = await loadFirst((cursor) =>
          type === "person"
            ? fetchPersonEmails(id, {
                recipient: label,
                limit: PAGE,
                cursor,
                trashed,
              })
            : fetchConversationEmails(id),
        );
        if (!page) return;
        setShown(`${type}:${id}`);
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not load messages");
      } finally {
        if (!silent && req === reqId.current) setLoading(false);
      }
    },
    [type, id, label, trashed, loadFirst],
  );

  useEffect(() => {
    reset();
    setShown(null);
    void load();
  }, [load, reset]);

  useEffect(() => onEmailSent(() => void load(true)), [load]);
  useEffect(() => onInboxRefresh(() => void load(true)), [load]);

  return {
    emails,
    setEmails,
    loading,
    error,
    reload: load,
    hasOlder,
    olderState,
    loadOlder: () => void loadOlder(),
    /** The open row can be marked read: a person's mail has to be shown first. */
    ready: type === "group" || (!!id && shown === `${type}:${id}`),
    /** Opening marks what is shown; a group is loaded, and marked, in full. */
    markOpened: () => {
      if (item?.type === "person")
        mail.ops.markShown(item, receivedIds(emails.slice(0, PAGE)));
      else if (item) mail.ops.markRead([item]);
    },
  };
}

/** Sender identities and inbox addresses (for From pickers, labels). */
let statsCache: Promise<Stats> | null = null;
export function useIdentities() {
  const [stats, setStats] = useState<Stats | null>(null);
  useEffect(() => {
    statsCache ??= fetchStats().catch((e) => {
      statsCache = null;
      throw e;
    });
    statsCache
      .then((loaded) => {
        // Access can be given at any time: ask again next time.
        if (loaded.recipients.length === 0) statsCache = null;
        setStats(loaded);
      })
      .catch(() => {});
  }, []);
  return {
    recipients: stats?.recipients ?? [],
    senderIdentities: stats?.senderIdentities ?? [],
    /** Without it, no recipients can also mean a slow or failed load. */
    loaded: stats !== null,
  };
}

/** Our inbox the message belongs to (where a reply goes out from). */
export function inboxOfEmail(email: Email): string | null {
  return email.type === "sent" ? email.fromAddress : email.recipient;
}

export function internalDomainsOf(
  identities: Array<{ email: string }>,
): string[] {
  const set = new Set<string>();
  for (const s of identities) {
    const at = s.email.lastIndexOf("@");
    if (at >= 0) set.add(s.email.slice(at + 1).toLowerCase());
  }
  return [...set];
}
