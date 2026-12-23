import { useEffect, useRef, useState } from "react";
import { MessageSquareText, Pencil, Plus, Trash2 } from "lucide-react";
import {
  MAX_SAVED_REPLY_BODY,
  MAX_SAVED_REPLY_NAME,
  fillSavedReply,
  normalizeSavedReply,
  savedReplyProblem,
} from "@worker/lib/saved-reply-text";
import {
  createSavedReply,
  deleteSavedReply,
  fetchSavedReplies,
  fetchStats,
  updateSavedReply,
  type SavedReply,
} from "@/lib/api";
import { useSession } from "@/lib/auth-client";
import { insertIntoTextarea } from "@/components/saved-replies/insert";
import { FORM_INPUT_CLASS, Field } from "@/components/PageForm";
import PageHeader, { PageContainer } from "@/components/PageHeader";
import TemplateTabs from "@/components/TemplateTabs";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const VARIABLES = [
  { label: "First name", tag: "{{first_name|there}}" },
  { label: "Full name", tag: "{{name|customer}}" },
  { label: "Email address", tag: "{{email|your address}}" },
  { label: "My name", tag: "{{my_name}}" },
];

const PREVIEW_EMAIL = "ana@example.com";
const EVERYONE = "";

const byName = (a: SavedReply, b: SavedReply) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

export default function SavedRepliesPage() {
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";
  const [replies, setReplies] = useState<SavedReply[]>([]);
  const [inboxes, setInboxes] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** The reply in the form, "new", or null when the form is closed. */
  const [editing, setEditing] = useState<SavedReply | "new" | null>(null);

  useEffect(() => {
    Promise.all([fetchSavedReplies(), fetchStats()])
      .then(([list, stats]) => {
        setReplies(list);
        setInboxes(stats.recipients);
      })
      .catch((e) => setError(errorText(e, "Could not load saved replies.")))
      .finally(() => setLoading(false));
  }, []);

  const canCreate = isAdmin || inboxes.length > 0;

  function handleSaved(saved: SavedReply) {
    setReplies((prev) =>
      [...prev.filter((r) => r.id !== saved.id), saved].sort(byName),
    );
    setEditing(null);
  }

  async function handleDelete(reply: SavedReply) {
    if (!confirm(`Delete the saved reply "${reply.name}"?`)) return;
    setError(null);
    try {
      await deleteSavedReply(reply.id);
      setReplies((prev) => prev.filter((r) => r.id !== reply.id));
    } catch (e) {
      setError(errorText(e, "Could not delete the saved reply."));
    }
  }

  const newButton = (
    <Button onClick={() => setEditing("new")}>
      <Plus />
      New saved reply
    </Button>
  );

  return (
    <PageContainer>
      <PageHeader
        title="Saved replies"
        subtitle="Short answers you use often. Type / while writing an email to insert one at the cursor."
        tabs={<TemplateTabs />}
        action={canCreate && replies.length > 0 ? newButton : undefined}
      />

      {error && (
        <p
          role="alert"
          className="mb-4 rounded-lg bg-destructive-subtle px-4 py-2 text-[13px] font-medium text-destructive"
        >
          {error}
        </p>
      )}

      {loading ? (
        <div className="pt-card divide-y divide-border-subtle" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex flex-col gap-2 px-5 py-4">
              <span className="pt-skel h-3 w-1/4" />
              <span className="pt-skel h-2.5 w-1/2" />
            </div>
          ))}
        </div>
      ) : replies.length === 0 ? (
        !error && (
          <div className="pt-card pt-empty">
            <span className="ic">
              <MessageSquareText size={18} />
            </span>
            <p>
              No saved replies yet. Write one for an answer your team gives
              often, with the customer's name filled in.
            </p>
            {canCreate && newButton}
          </div>
        )
      ) : (
        <ul className="pt-card divide-y divide-border-subtle overflow-hidden">
          {replies.map((reply) => {
            const canEdit = isAdmin || reply.inbox !== null;
            return (
              <li
                key={reply.id}
                data-testid="saved-reply-row"
                className="flex items-center gap-3 px-4 py-3 sm:gap-4 sm:px-5"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-medium text-text-primary">
                    {reply.name}
                  </p>
                  <p className="truncate text-[13px] text-text-secondary">
                    {reply.body}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-text-tertiary">
                    {reply.inbox ?? "Everyone"}
                  </p>
                </div>
                {canEdit && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Edit ${reply.name}`}
                      onClick={() => setEditing(reply)}
                    >
                      <Pencil />
                      <span className="max-sm:sr-only">Edit</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${reply.name}`}
                      onClick={() => handleDelete(reply)}
                      className="h-8 w-8 hover:bg-destructive-subtle hover:text-destructive"
                    >
                      <Trash2 />
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <SavedReplyForm
          reply={editing === "new" ? null : editing}
          inboxes={inboxes}
          isAdmin={isAdmin}
          myName={session?.user?.name || "Your name"}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
        />
      )}
    </PageContainer>
  );
}

function SavedReplyForm({
  reply,
  inboxes,
  isAdmin,
  myName,
  onClose,
  onSaved,
}: {
  reply: SavedReply | null;
  inboxes: string[];
  isAdmin: boolean;
  myName: string;
  onClose: () => void;
  onSaved: (reply: SavedReply) => void;
}) {
  const initial = {
    name: reply?.name ?? "",
    body: reply?.body ?? "",
    inbox: reply ? (reply.inbox ?? EVERYONE) : isAdmin ? EVERYONE : inboxes[0],
  };
  const [name, setName] = useState(initial.name);
  const [body, setBody] = useState(initial.body);
  const [inbox, setInbox] = useState(initial.inbox);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  // A deleted inbox keeps its replies, so its address may not be in the list.
  const choices =
    reply?.inbox && !inboxes.includes(reply.inbox)
      ? [reply.inbox, ...inboxes]
      : inboxes;
  const text = normalizeSavedReply(body);
  const problem = savedReplyProblem(text);

  function close() {
    const changed =
      name !== initial.name || body !== initial.body || inbox !== initial.inbox;
    if (changed && !confirm("Discard your changes to this saved reply?")) {
      return;
    }
    onClose();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const input = { name, body, inbox: inbox === EVERYONE ? null : inbox };
      onSaved(
        reply
          ? await updateSavedReply(reply.id, input)
          : await createSavedReply(input),
      );
    } catch (err) {
      setError(errorText(err, "Could not save the reply."));
      setSaving(false);
    }
  }

  function insertVariable(tag: string) {
    const el = bodyRef.current;
    if (el) insertIntoTextarea(el, el.selectionStart, el.selectionEnd, tag);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-[min(40rem,calc(100vw-1.5rem))] overflow-y-auto p-5 sm:p-6">
        <DialogHeader>
          <DialogTitle>
            {reply ? "Edit saved reply" : "New saved reply"}
          </DialogTitle>
          <DialogDescription>
            Plain text, inserted at the cursor. You can still change it before
            sending.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="min-w-0 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={MAX_SAVED_REPLY_NAME}
                placeholder="Refund steps"
                required
                autoFocus
              />
            </Field>
            <Field label="Who can use it">
              <select
                value={inbox}
                onChange={(e) => setInbox(e.target.value)}
                className={FORM_INPUT_CLASS}
              >
                {isAdmin && <option value={EVERYONE}>Everyone</option>}
                {choices.map((address) => (
                  <option key={address} value={address}>
                    {address}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div>
            <Field label="Text">
              <textarea
                ref={bodyRef}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                maxLength={MAX_SAVED_REPLY_BODY}
                rows={7}
                required
                className={`${FORM_INPUT_CLASS} h-auto resize-y py-2 leading-relaxed`}
              />
            </Field>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-text-tertiary">Insert:</span>
              {VARIABLES.map((v) => (
                <Button
                  key={v.tag}
                  type="button"
                  variant="outline"
                  size="sm"
                  title={v.tag}
                  onClick={() => insertVariable(v.tag)}
                >
                  {v.label}
                </Button>
              ))}
            </div>
            <p className="mt-2 text-xs text-text-tertiary">
              The word after | is used when we don't know the customer's name.
            </p>
          </div>
          {text &&
            (problem ? (
              <p className="text-[13px] font-medium text-destructive">
                {problem}
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {[
                  { label: "For Ana Kovač", customer: "Ana Kovač" },
                  { label: "For a customer without a name", customer: null },
                ].map(({ label, customer }) => (
                  <div key={label} className="min-w-0">
                    <p className="mb-1 text-xs text-text-tertiary">{label}</p>
                    <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-bg-subtle px-3 py-2 text-[13px] text-text-primary">
                      {fillSavedReply(text, {
                        name: customer,
                        email: PREVIEW_EMAIL,
                        myName,
                      })}
                    </p>
                  </div>
                ))}
              </div>
            ))}
          {error && (
            <p
              role="alert"
              className="text-[13px] font-medium text-destructive"
            >
              {error}
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={saving || !name.trim() || !text || !!problem}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
