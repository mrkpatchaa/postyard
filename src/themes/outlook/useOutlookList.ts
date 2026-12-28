import { useCallback, useEffect, useRef, useState } from "react";
import {
  deletePerson,
  fetchGroupedPeople,
  fetchStats,
  markConversationsRead,
  markPeopleRead,
  updateMailState,
  type GroupedItem,
  type GroupedPerson,
  type MailCategory,
  type MailFolder,
  type MailStateUndoStep,
  type Stats,
} from "@/lib/api";
import { itemKey, itemRef } from "@/hooks/useMailList";
import { useUnreadCount } from "@/hooks/useUnreadCount";
import { markMessagesRead } from "@/lib/folder-actions";
import { useRealtimeUpdates } from "@/hooks/useRealtimeUpdates";
import { onInboxRefresh } from "@/lib/inbox-events";
import { showToast } from "@/lib/toast";

/**
 * The Outlook message list. Grouped rows with optimistic mail-state
 * updates, plus what Outlook needs on top: the hasAttachment and
 * from filters, and pages that accumulate for infinite scroll (refreshes
 * reload every loaded page so rows never jump away under the user).
 */

export interface OutlookListQuery {
  folder: MailFolder;
  recipient?: string;
  q?: string;
  unread?: boolean;
  drafts?: boolean;
  sequenced?: boolean;
  hasAttachment?: boolean;
  from?: string;
  starred?: boolean;
  pinned?: boolean;
  after?: number;
  before?: number;
  subject?: string;
  sort?: "recency" | "unread" | "attachments";
  /** One server category, or several merged (Outlook "Other"). */
  categories?: MailCategory[];
  withTabCounts?: boolean;
}

export type StatePatch = {
  starred?: boolean;
  pinned?: boolean;
  archived?: boolean;
  snoozedUntil?: number | null;
  trashed?: boolean;
};

export type TabCounts = Record<MailCategory, { unread: number; new: number }>;

/** Order rows the way the server sorts them (for merged category pages). */
function compareRows(sort: OutlookListQuery["sort"]) {
  return (a: GroupedItem, b: GroupedItem) => {
    if (sort === "unread" && a.unreadCount > 0 !== b.unreadCount > 0)
      return a.unreadCount > 0 ? -1 : 1;
    if (sort === "attachments" && a.hasAttachment > 0 !== b.hasAttachment > 0)
      return a.hasAttachment > 0 ? -1 : 1;
    return b.lastEmailAt - a.lastEmailAt;
  };
}

const PAGE = 50;
/** After a page that failed: the end of the list in view asks again at once. */
const RETRY_MS = 5_000;

export function useOutlookList(query: OutlookListQuery, enabled = true) {
  const [items, setItems] = useState<GroupedItem[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const req = useRef(0);
  const inFlight = useRef<Promise<void>>(Promise.resolve());
  const key = JSON.stringify(query);
  const queryRef = useRef(query);
  queryRef.current = query;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // Rows taken out since the last full load: the server's rows moved up by
  // that many, or will once it has the change.
  const gone = useRef(new Set<string>());
  // Rows whose write has no answer yet, with the folder they leave: the server
  // may still list them there.
  const leaving = useRef(new Map<string, MailFolder>());
  // The last page added nothing: do not ask again before a full load.
  const [ended, setEnded] = useState(false);

  const [tabCounts, setTabCounts] = useState<TabCounts | null>(null);

  /** One page from the server; several categories are fetched and merged. */
  const fetchPage = async (
    page: number,
  ): Promise<{
    data: GroupedItem[];
    total: number;
    tabCounts?: TabCounts | null;
  }> => {
    const { categories, ...rest } = queryRef.current;
    const base = { ...rest, q: rest.q || undefined, page, limit: PAGE };
    if (!categories || categories.length <= 1) {
      return fetchGroupedPeople({ ...base, category: categories?.[0] });
    }
    const parts = await Promise.all(
      categories.map((category, i) =>
        fetchGroupedPeople({
          ...base,
          category,
          withTabCounts: i === 0 ? base.withTabCounts : undefined,
        }),
      ),
    );
    return {
      data: parts.flatMap((r) => r.data).sort(compareRows(rest.sort)),
      total: parts.reduce((n, r) => n + r.total, 0),
      tabCounts: parts[0]?.tabCounts,
    };
  };

  /** Load pages 1..n (n = pages loaded so far, or 1 on a new query). */
  const load = useCallback(
    async (opts?: { silent?: boolean; reset?: boolean }) => {
      const id = ++req.current;
      const n = opts?.reset ? 1 : pagesRef.current;
      const goneBefore = [...gone.current];
      const leavingNow = () =>
        [...leaving.current]
          .filter(([, folder]) => folder === queryRef.current.folder)
          .map(([k]) => k);
      const leavingBefore = leavingNow();
      let settle = () => {};
      inFlight.current = new Promise<void>((r) => (settle = r));
      if (!opts?.silent) setLoading(true);
      try {
        const res = await Promise.all(
          Array.from({ length: n }, (_, i) => fetchPage(i + 1)),
        );
        if (id !== req.current) return;
        const out = new Set([...leavingBefore, ...leavingNow()]);
        let left = 0;
        const seen = new Set<string>();
        const rows: GroupedItem[] = [];
        for (const r of res)
          for (const it of r.data) {
            const k = itemKey(it);
            if (!seen.has(k)) {
              seen.add(k);
              if (out.has(k)) left++;
              else rows.push(it);
            }
          }
        const multi = (queryRef.current.categories?.length ?? 0) > 1;
        setItems(multi ? rows.sort(compareRows(queryRef.current.sort)) : rows);
        setTotal(Math.max(0, (res[0]?.total ?? 0) - left));
        if (res[0]?.tabCounts) setTabCounts(res[0].tabCounts);
        if (opts?.reset) setPages(1);
        for (const k of goneBefore) if (!out.has(k)) gone.current.delete(k);
        setEnded(false);
        setError(null);
      } catch (e) {
        if (id !== req.current) return;
        setError(e instanceof Error ? e.message : "Could not load mail");
      } finally {
        if (id === req.current) setLoading(false);
        settle();
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [],
  );

  const loadStats = useCallback(() => {
    fetchStats()
      .then(setStats)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setItems([]);
    void load({ reset: true });
  }, [key, enabled, load]);

  useEffect(loadStats, [loadStats]);

  const hasMore = !ended && items.length < total;
  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      // A refresh on its way loads the pages there were when it began.
      await inFlight.current;
      const id = req.current;
      const next = pagesRef.current + 1;
      // The first rows of the next page can have moved into the ones before.
      const first = Math.max(1, next - Math.ceil(gone.current.size / PAGE));
      const res = await Promise.all(
        Array.from({ length: next - first + 1 }, (_, i) =>
          fetchPage(first + i),
        ),
      );
      if (id !== req.current) return;
      const seen = new Set([...itemsRef.current.map(itemKey), ...gone.current]);
      const added: GroupedItem[] = [];
      for (const row of res.flatMap((r) => r.data)) {
        const k = itemKey(row);
        if (seen.has(k)) continue;
        seen.add(k);
        added.push(row);
      }
      if (added.length === 0) {
        // Rows can have left the list somewhere else too: load what there is
        // once more, then stop.
        const again = load({ silent: true });
        const last = req.current;
        await again;
        if (last === req.current) setEnded(true);
        return;
      }
      setItems((prev) => {
        const all = [...prev, ...added];
        return (queryRef.current.categories?.length ?? 0) > 1
          ? all.sort(compareRows(queryRef.current.sort))
          : all;
      });
      setTotal(res[res.length - 1].total);
      setPages(next);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    } finally {
      setLoadingMore(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, loadingMore, hasMore]);

  const refresh = useCallback(() => {
    void load({ silent: true });
    loadStats();
  }, [load, loadStats]);

  useRealtimeUpdates(refresh);
  useEffect(() => onInboxRefresh(refresh), [refresh]);

  /**
   * Patch rows in place, or drop them from the view: `remove` is the write that
   * takes them out, and a refresh before its answer does not bring them back.
   */
  const patchLocal = useCallback(
    (
      targets: GroupedItem[],
      patch: Partial<GroupedItem>,
      remove?: Promise<unknown> | false,
    ) => {
      const keys = new Set(targets.map(itemKey));
      if (remove) {
        for (const k of keys) {
          gone.current.add(k);
          leaving.current.set(k, queryRef.current.folder);
        }
        const answered = () => {
          for (const k of keys) leaving.current.delete(k);
        };
        remove.then(answered, answered);
      }
      setItems((prev) => {
        const next = prev.map((it) =>
          keys.has(itemKey(it)) ? ({ ...it, ...patch } as GroupedItem) : it,
        );
        return remove ? next.filter((it) => !keys.has(itemKey(it))) : next;
      });
      if (remove) setTotal((t) => Math.max(0, t - keys.size));
    },
    [],
  );

  /**
   * Optimistic mail-state change; reloads on failure. Returns the server's
   * undo steps, or null when nothing was sent or it failed.
   */
  const applyState = useCallback(
    async (
      targets: GroupedItem[],
      patch: StatePatch,
      remove: boolean,
    ): Promise<MailStateUndoStep[] | null> => {
      if (targets.length === 0) return null;
      const local: Partial<GroupedItem> = {};
      if (patch.starred !== undefined) local.starred = patch.starred;
      if (patch.pinned !== undefined) local.pinned = patch.pinned;
      if (patch.archived !== undefined)
        local.archivedAt = patch.archived
          ? Math.floor(Date.now() / 1000)
          : null;
      if (patch.snoozedUntil !== undefined)
        local.snoozedUntil = patch.snoozedUntil;
      if (patch.trashed !== undefined)
        local.trashedAt = patch.trashed ? Math.floor(Date.now() / 1000) : null;
      const write = updateMailState(targets.map(itemRef), patch);
      patchLocal(targets, local, remove && write);
      try {
        return (await write).undo;
      } catch (e) {
        showToast({
          kind: "error",
          message: e instanceof Error ? e.message : "Could not update mail",
        });
        void load({ silent: true });
        return null;
      }
    },
    [patchLocal, load],
  );

  const { startCount, readStateChanged } = useUnreadCount(
    query.folder,
    query.recipient,
  );
  const markRead = useCallback(
    async (targets: GroupedItem[]) => {
      const t = targets.filter((x) => x.unreadCount > 0);
      if (!t.length) return;
      readStateChanged(t);
      patchLocal(t, { unreadCount: 0 });
      try {
        const people = t.filter((x) => x.type === "person").map((x) => x.id);
        const groups = t.filter((x) => x.type === "group").map((x) => x.id);
        await Promise.all([
          people.length ? markPeopleRead(people) : null,
          groups.length ? markConversationsRead(groups) : null,
        ]);
        loadStats();
      } catch (e) {
        showToast({
          kind: "error",
          message: e instanceof Error ? e.message : "Could not mark read",
        });
        void load({ silent: true });
      }
    },
    [patchLocal, loadStats, load, readStateChanged],
  );

  /**
   * Mark only these messages of a person read: the ones the open conversation
   * shows. The row then shows what is left, so its count is read again.
   */
  const markShown = useCallback(
    async (item: GroupedPerson, emailIds: string[]) => {
      if (!emailIds.length) return;
      const count = startCount(item);
      const { error: failed } = await markMessagesRead(
        [item.id],
        emailIds,
        100,
      );
      if (failed)
        showToast({
          kind: "error",
          message:
            failed instanceof Error ? failed.message : "Could not mark read",
        });
      // A list load that began before the marking has the old count.
      await inFlight.current;
      const unreadCount = await count();
      if (unreadCount !== null) patchLocal([item], { unreadCount });
      loadStats();
    },
    [startCount, patchLocal, loadStats],
  );

  const deletePeople = useCallback(
    async (targets: GroupedItem[]) => {
      const people = targets.filter((t) => t.type === "person");
      if (!people.length) return;
      const write = Promise.all(people.map((p) => deletePerson(p.id)));
      patchLocal(people, {}, write);
      try {
        await write;
        showToast({
          kind: "success",
          message:
            people.length === 1
              ? "Conversation deleted permanently"
              : `${people.length} conversations deleted permanently`,
        });
        loadStats();
      } catch (e) {
        showToast({
          kind: "error",
          message: e instanceof Error ? e.message : "Could not delete",
        });
        void load({ silent: true });
      }
    },
    [patchLocal, loadStats, load],
  );

  return {
    items,
    total,
    loading,
    loadingMore,
    error,
    stats,
    hasMore,
    loadMore,
    tabCounts,
    refresh,
    loadStats,
    patchLocal,
    applyState,
    markRead,
    markShown,
    readStateChanged,
    deletePeople,
  };
}

export type OutlookList = ReturnType<typeof useOutlookList>;
