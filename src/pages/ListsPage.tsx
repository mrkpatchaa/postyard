import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Archive, Plus, Users } from "lucide-react";
import {
  createList,
  deleteList,
  fetchLists,
  type SubscriberList,
} from "@/lib/api";
import PageHeader, { PageContainer } from "@/components/PageHeader";
import LoadError from "@/components/LoadError";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { appendById } from "@/lib/utils";

export default function ListsPage() {
  const [lists, setLists] = useState<SubscriberList[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Whether `lists` is an answer: a list made here is not the whole list.
  const [loaded, setLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Bumped to ask for the first page again.
  const [reloads, setReloads] = useState(0);
  // Which first page is on screen: an answer that belongs to an earlier one
  // is dropped.
  const run = useRef(0);
  const [showArchived, setShowArchived] = useState(false);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    description: "",
    fromAddress: "",
  });

  useEffect(() => {
    const current = ++run.current;
    // The old cursor belongs to the rows that are being replaced.
    setNextCursor(null);
    setLoaded(false);
    setLoadingMore(false);
    setLoadError(null);
    fetchLists({ includeArchived: showArchived })
      .then((r) => {
        if (run.current !== current) return;
        setLists(r.items);
        setNextCursor(r.nextCursor);
        setLoaded(true);
      })
      // `loaded` stays false: LoadError takes the place of the list.
      .catch(() => {})
      .finally(() => {
        if (run.current === current) setLoading(false);
      });
  }, [showArchived, reloads]);

  function reload() {
    setLoading(true);
    setReloads((n) => n + 1);
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const current = run.current;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const r = await fetchLists({
        includeArchived: showArchived,
        cursor: nextCursor,
      });
      if (run.current !== current) return;
      setLists((prev) => appendById(prev, r.items));
      setNextCursor(r.nextCursor);
    } catch {
      if (run.current === current) setLoadError("Failed to load more.");
    } finally {
      if (run.current === current) setLoadingMore(false);
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const created = await createList({
        name: form.name.trim(),
        description: form.description.trim() || null,
        fromAddress: form.fromAddress.trim(),
      });
      if (loaded) setLists((prev) => [created, ...prev]);
      else reload();
      setOpen(false);
      setForm({
        name: "",
        description: "",
        fromAddress: "",
      });
    } catch {
      setError("Could not create the list. Check the from address and retry.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(list: SubscriberList) {
    // Deliberately vague about which happens: the server decides based on
    // campaign history, and promising a delete we might not perform would be
    // worse than describing both outcomes.
    if (
      !confirm(
        `Remove "${list.name}"? Lists with campaign history are archived rather than deleted, so their delivery records stay intact.`,
      )
    ) {
      return;
    }
    try {
      const { outcome } = await deleteList(list.id);
      const archivedAt = Math.floor(Date.now() / 1000);
      setLists((prev) =>
        outcome === "archived" && showArchived
          ? prev.map((l) => (l.id === list.id ? { ...l, archivedAt } : l))
          : prev.filter((l) => l.id !== list.id),
      );
    } catch {
      alert("Could not remove this list.");
    }
  }

  // Nothing on screen, and nothing more to ask for.
  const noRows = lists.length === 0 && !nextCursor;

  return (
    <PageContainer>
      <PageHeader
        title="Lists"
        subtitle="Subscriber lists, their consent records, and the members campaigns send to."
        action={
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button>
                <Plus size={14} />
                New list
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>New list</DialogTitle>
              </DialogHeader>
              <form onSubmit={handleCreate} className="space-y-4">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-text-secondary">
                    Name
                  </span>
                  <input
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                    placeholder="Weekly digest"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-text-secondary">
                    From address
                  </span>
                  <input
                    required
                    type="email"
                    aria-describedby={error ? "new-list-error" : undefined}
                    value={form.fromAddress}
                    onChange={(e) =>
                      setForm({ ...form, fromAddress: e.target.value })
                    }
                    className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                    placeholder="news@yourdomain.com"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-text-secondary">
                    Description
                  </span>
                  <input
                    value={form.description}
                    onChange={(e) =>
                      setForm({ ...form, description: e.target.value })
                    }
                    className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                  />
                </label>
                {error && (
                  <p
                    id="new-list-error"
                    role="alert"
                    className="text-xs text-destructive"
                  >
                    {error}
                  </p>
                )}
                <Button type="submit" disabled={saving} className="w-full">
                  {saving ? "Creating…" : "Create list"}
                </Button>
              </form>
            </DialogContent>
          </Dialog>
        }
      />

      <div className="max-w-4xl">
        <div className="mb-3 flex items-center justify-between text-xs text-text-tertiary">
          <label className="inline-flex items-center gap-2 pointer-coarse:min-h-11">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => {
                setLoading(true);
                setShowArchived(e.target.checked);
              }}
            />
            Show archived
          </label>
          {!loading && loaded && lists.length > 0 && (
            <span>{`Lists (${lists.length}${nextCursor ? "+" : ""})`}</span>
          )}
        </div>

        {loadError && (
          <p role="alert" className="mb-3 text-xs font-medium text-destructive">
            {loadError}
          </p>
        )}

        {loading ? (
          <p className="text-sm font-light text-text-tertiary">Loading…</p>
        ) : !loaded ? (
          <LoadError
            message="The lists could not be loaded."
            onRetry={reload}
          />
        ) : noRows ? (
          <div className="rounded-[8px] bg-card p-10 text-center ring-1 ring-border">
            <span className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-accent-subtle">
              <Users size={20} className="text-accent-subtle-fg" />
            </span>
            <p className="mb-1 text-sm font-medium text-text-primary">
              No lists yet
            </p>
            <p className="text-xs font-light text-text-tertiary">
              A list holds subscribers and the consent record for each one.
            </p>
          </div>
        ) : (
          <div className="overflow-hidden rounded-[8px] bg-card ring-1 ring-border">
            <ul className="divide-y divide-border/60">
              {lists.map((list) => (
                <li
                  key={list.id}
                  data-testid="list-row"
                  data-list-id={list.id}
                  className="flex items-center justify-between gap-4 px-5 py-3.5 transition-colors hover:bg-text-primary/[0.02]"
                >
                  <Link
                    to={`/lists/${list.id}`}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[6px] bg-bg-muted">
                      <Users size={14} className="text-text-tertiary" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="truncate text-sm font-medium text-text-primary">
                          {list.name}
                        </p>
                        {list.archivedAt !== null && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-bg-muted px-2 py-0.5 text-[10px] font-medium text-text-tertiary">
                            <Archive size={9} />
                            archived
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-xs font-light text-text-tertiary">
                        {list.description || list.fromAddress}
                      </p>
                    </div>
                  </Link>
                  {list.archivedAt === null && (
                    <button
                      onClick={() => handleDelete(list)}
                      className="shrink-0 rounded-[6px] px-2.5 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {nextCursor && (
              <div className="border-t border-border px-5 py-3">
                <Button
                  variant="outline"
                  onClick={loadMore}
                  disabled={loadingMore}
                  className="w-full"
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </PageContainer>
  );
}
