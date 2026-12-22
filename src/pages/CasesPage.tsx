import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { LifeBuoy } from "lucide-react";
import CaseDetail from "@/components/cases/CaseDetail";
import CaseList from "@/components/cases/CaseList";
import CaseViewRail from "@/components/cases/CaseViewRail";
import { CASE_VIEWS, isCaseView } from "@/components/cases/case-text";
import { refreshCaseCounts, useCaseCountsState } from "@/hooks/useCaseCounts";
import { useRealtimeUpdates } from "@/hooks/useRealtimeUpdates";
import {
  fetchCases,
  fetchInboxAssignees,
  fetchStats,
  type CaseView,
  type InboxAssignee,
  type Stats,
  type SupportCase,
} from "@/lib/api";
import { onInboxRefresh } from "@/lib/inbox-events";

type MobilePane = "views" | "list" | "case";

/**
 * Support cases (docs/cases.md): the queue of the inboxes that use them, by
 * view, and one case at a time next to it. On a phone the three panes are
 * shown one at a time.
 */
export default function CasesPage() {
  const navigate = useNavigate();
  const { id: caseId = null } = useParams<{ id?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { inboxes: counts, loaded } = useCaseCountsState();
  const [stats, setStats] = useState<Stats | null>(null);
  const [assignees, setAssignees] = useState<
    ReadonlyMap<string, InboxAssignee[]>
  >(new Map());
  const [mobilePane, setMobilePane] = useState<MobilePane>(
    caseId ? "case" : "list",
  );

  const [cases, setCases] = useState<SupportCase[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // The first page is being read: "Load more" waits, since the cursor it
  // holds belongs to the page that is about to be replaced.
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Goes up when the open case should be read again.
  const [refreshKey, setRefreshKey] = useState(0);

  const viewParam = searchParams.get("view");
  const view: CaseView = isCaseView(viewParam) ? viewParam : "open";
  const inboxParam = searchParams.get("inbox")?.toLowerCase() ?? null;
  // One inbox with cases: that one. Several: all of them, unless one is asked.
  const inbox = useMemo(() => {
    if (counts.length === 1) return counts[0].inbox;
    return counts.some((entry) => entry.inbox === inboxParam)
      ? inboxParam
      : null;
  }, [counts, inboxParam]);
  const inboxKey = counts.map((entry) => entry.inbox).join(",");

  useEffect(() => {
    fetchStats()
      .then(setStats)
      .catch(() => {
        // The page works without display names; a reply needs them later.
      });
  }, []);

  useEffect(() => {
    if (!inboxKey) return;
    let alive = true;
    void Promise.all(
      inboxKey.split(",").map(async (address) => {
        try {
          return [address, await fetchInboxAssignees(address)] as const;
        } catch {
          return [address, [] as InboxAssignee[]] as const;
        }
      }),
    ).then((entries) => {
      if (alive) setAssignees(new Map(entries));
    });
    return () => {
      alive = false;
    };
  }, [inboxKey]);

  const inboxNames = useMemo(
    () =>
      new Map(
        (stats?.senderIdentities ?? []).map((identity) => [
          identity.email.toLowerCase(),
          identity.displayName,
        ]),
      ),
    [stats],
  );
  const internalDomains = useMemo(
    () =>
      (stats?.senderIdentities ?? [])
        .map((identity) => identity.email.split("@")[1]?.toLowerCase())
        .filter((domain): domain is string => Boolean(domain)),
    [stats],
  );

  // The list asked for last: an older answer that comes late is dropped.
  const asked = useRef(0);
  // A first read of this list is on its way: the read that replaces it
  // takes over its spinner and its error.
  const firstPending = useRef(false);
  const loadList = useCallback(
    async (refreshOnly: boolean) => {
      const mine = ++asked.current;
      if (!refreshOnly) {
        firstPending.current = true;
        setLoading(true);
        setError(null);
      }
      const quiet = !firstPending.current;
      setReading(true);
      try {
        const page = await fetchCases({ inbox: inbox ?? undefined, view });
        if (asked.current !== mine) return;
        setCases(page.cases);
        setNextCursor(page.nextCursor);
        setPages(1);
        setError(null);
      } catch (failure) {
        if (asked.current !== mine || quiet) return;
        setCases([]);
        setNextCursor(null);
        setError(
          failure instanceof Error ? failure.message : "Couldn’t load cases",
        );
      } finally {
        if (asked.current === mine) {
          firstPending.current = false;
          setLoading(false);
          setReading(false);
        }
      }
    },
    [inbox, view],
  );
  // For what ends later than the render it started in (an action on a case):
  // the list read again is the one on screen then.
  const loadListNow = useRef(loadList);
  loadListNow.current = loadList;

  // Also when the inboxes this user reads change: "all inboxes" is then
  // another list, and may hold cases they cannot read any more.
  useEffect(() => {
    if (!loaded || !inboxKey) return;
    void loadList(false);
  }, [inboxKey, loadList, loaded]);

  async function loadMore() {
    if (!nextCursor || loadingMore || reading) return;
    const mine = asked.current;
    setLoadingMore(true);
    try {
      const page = await fetchCases({
        inbox: inbox ?? undefined,
        view,
        cursor: nextCursor,
      });
      if (asked.current !== mine) return;
      setCases((current) => {
        const known = new Set(current.map((item) => item.id));
        return [
          ...current,
          ...page.cases.filter((item) => !known.has(item.id)),
        ];
      });
      setNextCursor(page.nextCursor);
      setPages((count) => count + 1);
    } catch {
      // The button stays: the next press asks again.
    } finally {
      setLoadingMore(false);
    }
  }

  // New mail, another tab's change, the window coming back: the open case
  // is read again, and so is the list while it is one page long. A longer
  // list is left as it is, so the reader keeps their place.
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const refresh = useCallback(() => {
    setRefreshKey((key) => key + 1);
    if (pagesRef.current === 1) void loadList(true);
  }, [loadList]);
  const onMail = useCallback(() => {
    refreshCaseCounts();
    refresh();
  }, [refresh]);
  useRealtimeUpdates(onMail);
  useEffect(() => onInboxRefresh(refresh), [refresh]);
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  useEffect(() => {
    if (caseId) setMobilePane("case");
  }, [caseId]);

  // The inboxes this user reads changed: the open case may be one they
  // cannot read any more, so it is asked for again.
  const inboxesBefore = useRef(inboxKey);
  useEffect(() => {
    if (inboxesBefore.current === inboxKey) return;
    // Not for the first answer: the case is being read for the first time.
    if (inboxesBefore.current) setRefreshKey((key) => key + 1);
    inboxesBefore.current = inboxKey;
  }, [inboxKey]);

  const search = searchParams.toString();
  const openCase = (id: string) =>
    navigate(`/cases/${encodeURIComponent(id)}${search ? `?${search}` : ""}`);
  const setParam = (name: "inbox" | "view", value: string | null) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (value) next.set(name, value);
      else next.delete(name);
      return next;
    });
    setMobilePane("list");
  };

  if (!loaded) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-text-tertiary">
        Loading cases…
      </div>
    );
  }

  if (counts.length === 0) {
    return (
      <div className="mx-auto flex w-full max-w-[1600px] flex-1 items-center justify-center px-4 py-16 md:px-6">
        <div className="max-w-md rounded-[8px] bg-card p-10 text-center ring-1 ring-border">
          <LifeBuoy className="mx-auto h-7 w-7 text-text-tertiary" />
          <h2 className="mt-3 text-base font-semibold text-text-primary">
            No inbox uses support cases
          </h2>
          <p className="mt-2 text-sm text-text-secondary">
            With cases on, each customer request has a status, an owner and a
            place in a queue. An admin turns them on for an inbox in{" "}
            <Link to="/inboxes" className="underline">
              Inboxes
            </Link>
            .
          </p>
        </div>
      </div>
    );
  }

  const viewLabel =
    CASE_VIEWS.find((entry) => entry.id === view)?.label ?? "Cases";
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-[1600px] flex-1 px-0 pb-3 pt-2 sm:px-4 md:px-6">
      <div className="flex min-h-[420px] flex-1 overflow-hidden bg-card sm:rounded-[8px] sm:ring-1 sm:ring-border">
        <CaseViewRail
          visible={mobilePane === "views"}
          counts={counts}
          inbox={inbox}
          view={view}
          inboxNames={inboxNames}
          onInboxChange={(next) => setParam("inbox", next)}
          onViewChange={(next) => setParam("view", next)}
        />
        <CaseList
          visible={mobilePane === "list"}
          title={
            inbox
              ? `${viewLabel} · ${inboxNames.get(inbox) || inbox}`
              : viewLabel
          }
          view={view}
          cases={cases}
          loading={loading}
          loadingMore={loadingMore || reading}
          error={error}
          nextCursor={nextCursor}
          selectedId={caseId}
          showInbox={inbox === null}
          assignees={assignees}
          onBackToViews={() => setMobilePane("views")}
          onSelect={openCase}
          onLoadMore={() => void loadMore()}
        />
        <CaseDetail
          visible={mobilePane === "case"}
          caseId={caseId}
          refreshKey={refreshKey}
          readableInboxes={inboxKey}
          assignees={assignees}
          senderIdentities={stats?.senderIdentities ?? []}
          internalDomains={internalDomains}
          onBack={() => {
            navigate(`/cases${search ? `?${search}` : ""}`);
            setMobilePane("list");
          }}
          onOpenCase={openCase}
          onChanged={() => {
            refreshCaseCounts();
            // Their own change: the list follows it, from the top.
            void loadListNow.current(true);
          }}
        />
      </div>
    </div>
  );
}
