import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus, Send } from "lucide-react";
import {
  createCampaign,
  fetchCampaigns,
  fetchLists,
  fetchTemplates,
  type Campaign,
  type CampaignStatus,
  type SubscriberList,
  type EmailTemplate,
} from "@/lib/api";
import PageHeader, { PageContainer } from "@/components/PageHeader";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { appendById } from "@/lib/utils";

/** The kind of `pt-chip` for each status. */
export const STATUS_STYLE: Record<CampaignStatus, string> = {
  draft: "",
  scheduled: "info",
  overdue: "warn",
  preparing: "accent",
  sending: "accent",
  sent: "ok",
  completed_with_failures: "warn",
  cancelled: "",
  stalled: "bad",
};

export function statusLabel(status: CampaignStatus): string {
  return status.replace(/_/g, " ");
}

/** Every list a campaign can go to, up to 20 pages of 100. */
async function fetchAllLists(): Promise<SubscriberList[]> {
  const all: SubscriberList[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const r = await fetchLists({ cursor, limit: 100 });
    all.push(...r.items);
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return all;
}

export default function CampaignsPage() {
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The first page until the dialog opens: enough to know that a list exists.
  const [lists, setLists] = useState<SubscriberList[]>([]);
  const [listsStatus, setListsStatus] = useState<"idle" | "loading" | "failed">(
    "idle",
  );
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    subject: "",
    templateSlug: "",
    listId: "",
  });

  useEffect(() => {
    Promise.all([fetchCampaigns(), fetchLists(), fetchTemplates()])
      .then(([c, l, t]) => {
        setCampaigns(c.items);
        setNextCursor(c.nextCursor);
        setLists(l.items);
        setTemplates(t);
      })
      .catch(() => setLoadError("Failed to load the campaigns."))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!open) return;
    let closed = false;
    setListsStatus("loading");
    fetchAllLists().then(
      (all) => {
        if (closed) return;
        setLists(all);
        setListsStatus("idle");
      },
      () => {
        if (!closed) setListsStatus("failed");
      },
    );
    return () => {
      closed = true;
    };
  }, [open]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const r = await fetchCampaigns({ cursor: nextCursor });
      setCampaigns((prev) => appendById(prev, r.items));
      setNextCursor(r.nextCursor);
    } catch {
      setLoadError("Failed to load more.");
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const created = await createCampaign({
        name: form.name.trim(),
        subject: form.subject.trim(),
        // Omitted entirely when blank: sending an empty slug would look like
        // a request to seed from a template named "".
        ...(form.templateSlug ? { templateSlug: form.templateSlug } : {}),
        listId: form.listId,
      });
      setCampaigns((prev) => [created, ...prev]);
      setOpen(false);
      setForm({ name: "", subject: "", templateSlug: "", listId: "" });
      // Straight to the campaign, not back to the list. Creating one is the
      // start of editing it — scheduling, previewing, test-sending all live on
      // the detail page, and bouncing to the list makes every one of those an
      // extra click away from where the operator already is.
      navigate(`/campaigns/${created.id}`);
    } catch {
      setError("Could not create the campaign.");
    } finally {
      setSaving(false);
    }
  }

  // Only a list is required now — content is authored on the campaign.
  const canCreate = lists.length > 0;
  const noList = !canCreate && !loading && !loadError;

  return (
    <PageContainer>
      <PageHeader
        title="Campaigns"
        subtitle="One-off sends to a list. Content is frozen the moment a campaign leaves draft."
        action={
          <>
            {noList && (
              <p
                id="campaign-needs-list"
                className="text-xs text-text-secondary"
              >
                A campaign needs at least one list.
              </p>
            )}
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button
                  disabled={!canCreate}
                  aria-describedby={noList ? "campaign-needs-list" : undefined}
                >
                  <Plus size={14} />
                  New campaign
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>New campaign</DialogTitle>
                </DialogHeader>
                <form onSubmit={handleCreate} className="space-y-4">
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-text-secondary">
                      Name
                    </span>
                    <input
                      required
                      aria-label="Campaign name"
                      aria-describedby={
                        error ? "new-campaign-error" : undefined
                      }
                      value={form.name}
                      onChange={(e) =>
                        setForm({ ...form, name: e.target.value })
                      }
                      className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                      placeholder="March digest"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-text-secondary">
                      Subject
                    </span>
                    <input
                      required
                      aria-label="Campaign subject"
                      value={form.subject}
                      onChange={(e) =>
                        setForm({ ...form, subject: e.target.value })
                      }
                      className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-text-secondary">
                      List
                    </span>
                    <select
                      required
                      aria-label="Campaign list"
                      aria-describedby={
                        listsStatus === "failed"
                          ? "campaign-lists-error"
                          : undefined
                      }
                      value={form.listId}
                      onChange={(e) =>
                        setForm({ ...form, listId: e.target.value })
                      }
                      className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                    >
                      <option value="">
                        {listsStatus === "loading"
                          ? "Loading lists…"
                          : "Choose a list…"}
                      </option>
                      {lists.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name}
                        </option>
                      ))}
                    </select>
                    {listsStatus === "failed" && (
                      <span
                        id="campaign-lists-error"
                        role="alert"
                        className="mt-1 block text-xs text-destructive"
                      >
                        Not all lists could be loaded. Close this window and
                        open it again to retry.
                      </span>
                    )}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-medium text-text-secondary">
                      Start from
                    </span>
                    <select
                      aria-label="Campaign starting point"
                      value={form.templateSlug}
                      onChange={(e) =>
                        setForm({ ...form, templateSlug: e.target.value })
                      }
                      className="w-full rounded-[6px] border border-border bg-card px-3 py-2 text-sm"
                    >
                      <option value="">Blank — write it on the campaign</option>
                      {templates.map((t) => (
                        <option key={t.slug} value={t.slug}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                    <span className="mt-1 block text-[11px] text-text-tertiary">
                      A template is only a starting point — its content is
                      copied in, and you edit it on the campaign afterwards.
                    </span>
                  </label>
                  {error && (
                    <p
                      id="new-campaign-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {error}
                    </p>
                  )}
                  <Button type="submit" disabled={saving} className="w-full">
                    {saving ? "Creating…" : "Create draft"}
                  </Button>
                </form>
              </DialogContent>
            </Dialog>
          </>
        }
      />

      <div className="max-w-4xl">
        {!loading && campaigns.length > 0 && (
          <p className="mb-3 text-xs text-text-tertiary">
            {`Campaigns (${campaigns.length}${nextCursor ? "+" : ""})`}
          </p>
        )}
        {loadError && (
          <p role="alert" className="mb-3 text-xs font-medium text-destructive">
            {loadError}
          </p>
        )}

        {loading ? (
          <p className="text-sm font-light text-text-tertiary">Loading…</p>
        ) : loadError && campaigns.length === 0 ? null : campaigns.length ===
          0 ? (
          <div className="rounded-[8px] bg-card p-10 text-center ring-1 ring-border">
            <span className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-accent-subtle">
              <Send size={20} className="text-accent-subtle-fg" />
            </span>
            <p className="mb-1 text-sm font-medium text-text-primary">
              No campaigns yet
            </p>
            <p className="text-xs font-light text-text-tertiary">
              {canCreate
                ? "Create a draft, preview it, then send when you're ready."
                : "Create a list first."}
            </p>
          </div>
        ) : (
          <div className="overflow-hidden rounded-[8px] bg-card ring-1 ring-border">
            <ul className="divide-y divide-border/60">
              {campaigns.map((c) => (
                <li
                  key={c.id}
                  data-testid="campaign-row"
                  data-campaign-id={c.id}
                  className="transition-colors hover:bg-text-primary/[0.02]"
                >
                  <Link
                    to={`/campaigns/${c.id}`}
                    className="flex items-center gap-3 px-5 py-3.5"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[6px] bg-bg-muted">
                      <Send size={14} className="text-text-tertiary" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="truncate text-sm font-medium text-text-primary">
                          {c.name}
                        </p>
                        <span
                          className={`pt-chip shrink-0 ${STATUS_STYLE[c.status]}`}
                        >
                          {statusLabel(c.status)}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs font-light text-text-tertiary">
                        {c.subject}
                      </p>
                    </div>
                  </Link>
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
