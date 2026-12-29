import { useState, useEffect, useMemo, useRef } from "react";
import { useMyInboxes } from "@/hooks/useMyInboxes";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import {
  useParams,
  useNavigate,
  Link,
  useSearchParams,
} from "react-router-dom";
import {
  ArrowLeft,
  BookOpen,
  ChevronDown,
  Code2,
  Eye,
  Sparkles,
  Wand2,
  Blocks,
} from "lucide-react";
import HtmlCodeEditor from "@/components/HtmlCodeEditor";
import BlockEditor from "@/components/blocks/BlockEditor";
import PageHeader, { PageContainer } from "@/components/PageHeader";
import {
  CodeBlock,
  Field,
  FORM_INPUT_CLASS,
  PaneLabel,
  SectionHeader,
} from "@/components/PageForm";
import {
  ApiError,
  fetchTemplate,
  createTemplate,
  updateTemplate,
} from "@/lib/api";
import { compile } from "@worker/lib/blocks/compile";
import {
  BlockDocumentSchema,
  type BlockDocument,
} from "@worker/lib/blocks/schema";
import {
  analyzeTemplateClient,
  chipLabel,
  isSectionName,
  renderPreview,
  sampleValues,
  sectionChipLabel,
  type TemplateAnalysis,
} from "@/lib/template-syntax";
import { useSession } from "@/lib/auth-client";
import { serverErrorMessage } from "@/lib/error-message";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

const EMPTY_ANALYSIS: TemplateAnalysis = {
  required: [],
  optional: [],
  sections: [],
};

/** Lightweight HTML pretty-printer for the "Format" button — adds line
 *  breaks between adjacent tags and indents nested blocks. */
function formatHtml(input: string): string {
  return input
    .replace(/></g, ">\n<")
    .replace(/\n\s*/g, "\n")
    .split("\n")
    .reduce<{ lines: string[]; indent: number }>(
      (acc, line) => {
        const trimmed = line.trim();
        if (!trimmed) return acc;
        const isClosing = /^<\//.test(trimmed);
        const isSelfClosing =
          /\/>$/.test(trimmed) ||
          /^<(br|hr|img|input|meta|link)\b/i.test(trimmed);
        if (isClosing) acc.indent = Math.max(0, acc.indent - 1);
        acc.lines.push("  ".repeat(acc.indent) + trimmed);
        if (!isClosing && !isSelfClosing && /^<[^/!]/.test(trimmed))
          acc.indent++;
        return acc;
      },
      { lines: [], indent: 0 },
    )
    .lines.join("\n");
}

type ViewMode = "split" | "code" | "preview";

const FORM_ID = "template-form";
/** The Inbox field's value for a template without an inbox. */
const EVERYONE = "";

/** Each template gets its own editor: nothing typed or loaded carries over. */
export default function TemplateEditorPage() {
  const { slug } = useParams<{ slug: string }>();
  return <TemplateEditor key={slug ?? ""} slug={slug} />;
}

function TemplateEditor({ slug }: { slug?: string }) {
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const isEdit = Boolean(slug);

  const [name, setName] = useState("");
  const [slugValue, setSlugValue] = useState("");
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  // `format` is fixed for the life of a template except for the one-way
  // block → html conversion; the server refuses the reverse.
  const [format, setFormat] = useState<"html" | "block">(
    searchParams.get("format") === "block" ? "block" : "html",
  );
  const [bodyJson, setBodyJson] = useState<BlockDocument | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Set by a successful load only: without it there is no form and no Save.
  const [loadedSlug, setLoadedSlug] = useState<string | null>(null);
  const ready = !isEdit || loadedSlug === slug;
  const [loadError, setLoadError] = useState<"missing" | "failed" | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  const {
    inboxes,
    failed: inboxesFailed,
    retry: retryInboxes,
  } = useMyInboxes();
  // The loaded template's inbox. A new one starts shared for an admin, and
  // on the first of their inboxes for a member.
  const [loadedInbox, setLoadedInbox] = useState(EVERYONE);
  const initialInbox =
    isEdit || isAdmin ? loadedInbox : (inboxes?.[0] ?? EVERYONE);
  const [pickedInbox, setPickedInbox] = useState<string | null>(null);
  const inbox = pickedInbox ?? initialInbox;
  // A deleted inbox keeps its templates, so its address may not be listed.
  const inboxChoices =
    initialInbox !== EVERYONE && !inboxes?.includes(initialInbox)
      ? [initialInbox, ...(inboxes ?? [])]
      : (inboxes ?? []);
  const needsInbox = !isEdit && !isAdmin && inboxes?.length === 0;
  // Until a member's inboxes are known, nobody can say whether they may save.
  const inboxUnknown = !isEdit && !isAdmin && inboxes === null;

  // It has no inbox: a member may read it, only an admin changes it.
  const readOnly = isEdit && ready && loadedInbox === EVERYONE && !isAdmin;
  const canSave = ready && !readOnly && (isEdit || inboxes !== null);
  const [viewMode, setViewMode] = useState<ViewMode>("split");
  // What was last loaded or saved, to tell when there are unsaved edits.
  const [saved, setSaved] = useState(() =>
    JSON.stringify({
      name: "",
      slugValue: "",
      subject: "",
      bodyHtml: "",
      bodyJson: null,
    }),
  );
  const dirty =
    ready &&
    !needsInbox &&
    (inbox !== initialInbox ||
      JSON.stringify({ name, slugValue, subject, bodyHtml, bodyJson }) !==
        saved);
  const { confirmLeave, release } = useUnsavedGuard(dirty);

  /**
   * For a block template the body is compiled here, by the same module the
   * worker runs on save. That is the payoff for keeping the compiler pure and
   * dependency-free: the preview is not an approximation of the email, it is
   * the email. A document mid-edit can fail validation (an empty button href,
   * say) — fall back to the last good HTML rather than blanking the preview.
   */
  const lastGoodHtml = useRef("");
  const effectiveHtml = useMemo(() => {
    if (format !== "block") return bodyHtml;
    if (!bodyJson) return "";
    const parsed = BlockDocumentSchema.safeParse(bodyJson);
    if (!parsed.success) return lastGoodHtml.current;
    lastGoodHtml.current = compile(parsed.data);
    return lastGoodHtml.current;
  }, [format, bodyHtml, bodyJson]);

  // A section left open mid-keystroke (e.g. typing "{{#items}}" before its
  // closing tag) is a normal, transient state, not a bug — fall back to an
  // empty analysis rather than crashing the page on every keystroke.
  const analysis = useMemo(() => {
    try {
      return analyzeTemplateClient(subject, effectiveHtml);
    } catch {
      return EMPTY_ANALYSIS;
    }
  }, [subject, effectiveHtml]);

  const previewHtml = useMemo(() => {
    try {
      return renderPreview(effectiveHtml, sampleValues(analysis));
    } catch {
      // Unbalanced sections mid-edit are normal — show the source instead.
      return effectiveHtml;
    }
  }, [effectiveHtml, analysis]);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    setLoadError(null);
    fetchTemplate(slug)
      .then((t) => {
        if (cancelled) return;
        setName(t.name);
        setSlugValue(t.slug);
        setSubject(t.subject);
        setBodyHtml(t.bodyHtml);
        setFormat(t.format ?? "html");
        setBodyJson(t.bodyJson ?? null);
        setLoadedInbox(t.fromAddress ?? EVERYONE);
        setSaved(
          JSON.stringify({
            name: t.name,
            slugValue: t.slug,
            subject: t.subject,
            bodyHtml: t.bodyHtml,
            bodyJson: t.bodyJson ?? null,
          }),
        );
        setLoadedSlug(slug);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(
          err instanceof ApiError && err.status === 404 ? "missing" : "failed",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [slug, loadAttempt]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canSave || saving) return;
    // `required` accepts a value of spaces only.
    const details = { name: name.trim(), subject: subject.trim() };
    if (!details.name || !details.subject) {
      setError(
        details.name
          ? "Enter a subject line."
          : "Enter a name for the template.",
      );
      return;
    }
    setSaving(true);
    setError("");
    try {
      // A block template never sends `bodyHtml` — the server compiles it, and
      // the API refuses a client-supplied one precisely so the two cannot drift.
      const body =
        format === "block"
          ? { format: "block" as const, bodyJson: bodyJson ?? undefined }
          : { bodyHtml };
      const fromAddress = inbox === EVERYONE ? null : inbox;

      if (isEdit) {
        await updateTemplate(slug!, {
          ...details,
          ...body,
          ...(inbox !== initialInbox ? { fromAddress } : {}),
        });
      } else {
        await createTemplate({
          slug: slugValue,
          ...details,
          ...body,
          fromAddress,
        });
      }
      release();
      navigate("/templates");
    } catch (err) {
      setError(serverErrorMessage(err) ?? "Failed to save template");
    } finally {
      setSaving(false);
    }
  }

  // Nothing to edit: say why, with no form and no Save.
  if (loadError || needsInbox || (inboxUnknown && inboxesFailed)) {
    return (
      <PageContainer>
        <BackLink />
        <PageHeader title={isEdit ? "Edit template" : "New template"} />
        <div className="pt-card pt-empty" role="alert">
          <p>
            {needsInbox
              ? "You need an inbox to create a template."
              : loadError === "missing"
                ? "This template does not exist, or you cannot use it."
                : inboxUnknown
                  ? "Couldn't load your inboxes."
                  : "Couldn't load this template."}
          </p>
          {loadError === "failed" || inboxUnknown ? (
            <Button
              variant="outline"
              onClick={() =>
                inboxUnknown ? retryInboxes() : setLoadAttempt((n) => n + 1)
              }
            >
              Try again
            </Button>
          ) : (
            <Button variant="outline" asChild>
              <Link to="/templates">Back to templates</Link>
            </Button>
          )}
        </div>
      </PageContainer>
    );
  }

  if (!ready || inboxUnknown) {
    return (
      <PageContainer>
        <div className="flex flex-col gap-4" aria-busy="true">
          <span className="pt-skel h-6 w-48" />
          <span className="pt-skel h-40 w-full rounded-2xl" />
          <span className="pt-skel h-[420px] w-full rounded-2xl" />
        </div>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <BackLink />

      <PageHeader
        title={isEdit ? name || "Edit template" : "New template"}
        subtitle={
          isEdit && slugValue ? (
            <span className="font-code text-xs">{slugValue}</span>
          ) : (
            "Reusable HTML email with {{variable}} interpolation."
          )
        }
        action={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => confirmLeave() && navigate("/templates")}
            >
              Cancel
            </Button>
            <Button type="submit" form={FORM_ID} disabled={saving || !canSave}>
              {saving ? "Saving…" : isEdit ? "Save changes" : "Create template"}
            </Button>
          </div>
        }
      />

      {readOnly && (
        <p
          role="status"
          className="mb-4 rounded-xl border border-border bg-bg-subtle px-4 py-2.5 text-[13px] text-text-secondary"
        >
          Only an admin can change a template shared by every inbox.
        </p>
      )}

      {error && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-destructive/25 bg-destructive-subtle px-4 py-2.5 text-[13px] text-destructive"
        >
          {error}
        </div>
      )}

      {/* A save ends on another page: nothing can be typed while it runs. */}
      <form
        id={FORM_ID}
        onSubmit={handleSave}
        inert={saving}
        className="space-y-5"
      >
        {/* --- Details card --- */}
        <section className="pt-card p-5">
          <SectionHeader
            icon={Sparkles}
            title="Details"
            subtitle="The template's identity. Slug is the stable id used by the API and sequences."
          />

          <div className="mt-4 space-y-4">
            <Field label="Name" hint="Shown in the template picker.">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Welcome email"
                required
                readOnly={readOnly}
                className={FORM_INPUT_CLASS}
              />
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Slug"
                hint={
                  isEdit
                    ? "Slug can't change once a template is created."
                    : "Lowercase letters, numbers, hyphens."
                }
              >
                <input
                  value={slugValue}
                  onChange={(e) => setSlugValue(e.target.value)}
                  placeholder="welcome-email"
                  // The hyphen is escaped: browsers read a pattern with the
                  // `v` flag, and ignore one that is not valid under it.
                  pattern="[a-z0-9\-]+"
                  title="Lowercase letters, numbers, and hyphens only"
                  disabled={isEdit}
                  required
                  className={cn(
                    FORM_INPUT_CLASS,
                    "font-code",
                    isEdit && "opacity-60",
                  )}
                />
              </Field>

              <Field
                label="Subject line"
                hint={
                  <>
                    Use{" "}
                    <code className="font-code rounded bg-bg-muted px-1 py-0.5 text-[11px]">
                      {`{{variable}}`}
                    </code>{" "}
                    for placeholders. Plain text here, not HTML — values are
                    substituted unescaped, unlike the body.
                  </>
                }
              >
                <input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Welcome, {{name}}!"
                  required
                  readOnly={readOnly}
                  className={FORM_INPUT_CLASS}
                />
              </Field>
            </div>

            <div>
              <Field
                label="Inbox"
                hint={
                  inbox !== EVERYONE && "Only this inbox's members can use it."
                }
              >
                {inboxes ? (
                  <select
                    value={inbox}
                    onChange={(e) => setPickedInbox(e.target.value)}
                    required={!isAdmin}
                    disabled={readOnly}
                    className={FORM_INPUT_CLASS}
                  >
                    {(isAdmin || readOnly) && (
                      <option value={EVERYONE}>All inboxes</option>
                    )}
                    {inboxChoices.map((address) => (
                      <option key={address} value={address}>
                        {address}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    value={
                      !inboxesFailed
                        ? "Loading…"
                        : isEdit
                          ? inbox || "All inboxes"
                          : ""
                    }
                    disabled
                    className={FORM_INPUT_CLASS}
                  />
                )}
              </Field>
              {inboxesFailed && (
                <div
                  role="alert"
                  className="mt-2 flex items-center gap-2 text-[13px] text-destructive"
                >
                  Couldn't load your inboxes.
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={retryInboxes}
                  >
                    Try again
                  </Button>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* --- Body card with HTML editor + live preview --- */}
        <section className="pt-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
            <div className="min-w-0">
              <h2 className="inline-flex items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] text-text-primary">
                {format === "block" ? (
                  <Blocks size={15} className="text-text-secondary" />
                ) : (
                  <Code2 size={15} className="text-text-secondary" />
                )}
                Body
              </h2>
              <p className="mt-0.5 text-[13px] text-text-secondary">
                {format === "block"
                  ? "Arrange blocks on the left, see the compiled email on the right."
                  : "Author HTML on the left, see the rendered email on the right."}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <ViewToggle mode={viewMode} onChange={setViewMode} />
              {format === "block" && (
                <span className="pt-chip accent">
                  <Blocks size={11} />
                  Blocks
                </span>
              )}
              <button
                type="button"
                onClick={() => setBodyHtml(formatHtml(bodyHtml))}
                hidden={format === "block"}
                disabled={!bodyHtml || readOnly}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-card px-2.5 text-[13px] font-medium text-text-primary shadow-card ring-1 ring-inset ring-border-strong transition-colors hover:bg-bg-subtle disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Wand2 size={14} className="text-text-secondary" />
                Format
              </button>
            </div>
          </div>

          {/* Inline auto-detected variables, grouped by contract: required
              names fail the send if missing, optional ones render empty,
              and sections need an array/object rather than a plain value.
              Blank when none, so the strip doesn't take space until
              something useful shows up. */}
          {(analysis.required.length > 0 ||
            analysis.optional.length > 0 ||
            analysis.sections.length > 0) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-bg-subtle px-5 py-2.5">
              <VarGroup
                label="Required"
                // Section names get their own accurate chip (with the right
                // sigil) in the Sections group below — showing them again
                // here as bare `{{name}}` would be a string that never
                // actually appears in the template.
                items={analysis.required
                  .filter((v) => !isSectionName(analysis, v))
                  .map((v) => ({ name: v, label: `{{${v}}}` }))}
                className="accent"
              />
              <VarGroup
                label="Optional"
                // Same exclusion: an inverted or `?`-marked section lands in
                // `analysis.optional` too, but its optionality is already
                // shown correctly (as ^ or #...?) in the Sections chip.
                items={analysis.optional
                  .filter((v) => !isSectionName(analysis, v))
                  .map((v) => ({ name: v, label: `{{${v}?}}` }))}
                className=""
              />
              <VarGroup
                label="Sections"
                items={analysis.sections.map((s) => ({
                  name: s.name,
                  label: sectionChipLabel(s, analysis),
                }))}
                className="ok"
              />
            </div>
          )}

          <div className="grid h-[520px] grid-cols-1 md:grid-cols-2">
            {/* HTML editor */}
            {viewMode !== "preview" && (
              <div
                className={cn(
                  "flex min-w-0 flex-col",
                  viewMode === "split" &&
                    "border-b border-border md:border-b-0 md:border-r",
                  viewMode === "code" && "md:col-span-2",
                )}
              >
                <PaneLabel>
                  {format === "block" ? "Blocks" : "HTML source"}
                </PaneLabel>
                <div
                  className="flex min-h-0 flex-1 flex-col"
                  // Enter in a block's own field (a button's link, say) must
                  // not submit the form.
                  onKeyDownCapture={(e) => {
                    if (
                      e.key === "Enter" &&
                      e.target instanceof HTMLInputElement
                    )
                      e.preventDefault();
                  }}
                >
                  {format === "block" ? (
                    <BlockEditor
                      value={bodyJson}
                      onChange={setBodyJson}
                      readOnly={readOnly}
                      ariaLabel="Template text"
                    />
                  ) : (
                    <HtmlCodeEditor
                      value={bodyHtml}
                      onChange={setBodyHtml}
                      readOnly={readOnly}
                      ariaLabel="Template text"
                    />
                  )}
                </div>
              </div>
            )}

            {/* Live preview */}
            {viewMode !== "code" && (
              <div
                className={cn(
                  "flex min-w-0 flex-col",
                  viewMode === "preview" && "md:col-span-2",
                )}
              >
                <PaneLabel>Preview</PaneLabel>
                <div className="email-surface min-h-0 flex-1 !rounded-none !shadow-none">
                  <iframe
                    title="Email preview"
                    sandbox="allow-same-origin"
                    srcDoc={previewHtml}
                    className="h-full w-full"
                  />
                </div>
              </div>
            )}
          </div>
        </section>

        {/* --- Syntax & styling reference (collapsible) --- */}
        <SyntaxCard />

        {/* --- API reference (collapsible, no longer a slide-over) --- */}
        <ApiReferenceCard slug={slugValue || slug || ""} analysis={analysis} />
      </form>
    </PageContainer>
  );
}

/* --------------------------------- helpers --------------------------------- */

/** Breadcrumb back-link, sits above the page header. */
function BackLink() {
  return (
    <Link
      to="/templates"
      className="-mt-1 mb-2 inline-flex items-center gap-1 text-[13px] font-medium text-text-secondary transition-colors hover:text-text-primary"
    >
      <ArrowLeft size={14} />
      Templates
    </Link>
  );
}

interface ViewToggleProps {
  mode: ViewMode;
  onChange: (m: ViewMode) => void;
}

function ViewToggle({ mode, onChange }: ViewToggleProps) {
  return (
    <div className="pt-seg" role="group" aria-label="Editor view">
      <ToggleButton
        active={mode === "code"}
        onClick={() => onChange("code")}
        icon={Code2}
        label="Code"
      />
      <ToggleButton
        active={mode === "split"}
        onClick={() => onChange("split")}
        icon={Sparkles}
        label="Split"
      />
      <ToggleButton
        active={mode === "preview"}
        onClick={() => onChange("preview")}
        icon={Eye}
        label="Preview"
      />
    </div>
  );
}

function ToggleButton({
  active,
  onClick,
  icon: Icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ElementType;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(active && "on")}
    >
      <Icon />
      {label}
    </button>
  );
}

/* ------------------------------- variable chips ------------------------------- */

/** Whether `name` belongs to a section, so plain-variable groups can skip it
 *  — a section already gets its own chip with the correct sigil below. */
function VarGroup({
  label,
  items,
  className,
}: {
  label: string;
  items: Array<{ name: string; label: string }>;
  className: string;
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="font-label text-[10.5px] text-text-tertiary">
        {label}
      </span>
      {items.map((item) => (
        <code
          key={item.name}
          className={cn("pt-chip font-code !font-medium", className)}
        >
          {item.label}
        </code>
      ))}
    </div>
  );
}

/* --------------------------- syntax & styling card --------------------------- */

const SYNTAX_ROWS: Array<{ tag: string; meaning: string }> = [
  {
    tag: "{{key}}",
    meaning:
      "Value, HTML-escaped in the body. The subject is plain text, so it's substituted unescaped there.",
  },
  {
    tag: "{{{key}}}",
    meaning: "Value, raw. Only for HTML you generated yourself.",
  },
  {
    tag: "{{key?}}",
    meaning: "Optional — renders empty instead of failing the send.",
  },
  { tag: "{{key|nl2br}}", meaning: "Escaped, then newlines become <br>." },
  {
    tag: "{{#key}}…{{/key}}",
    meaning: "Renders if truthy; repeats for each item in an array.",
  },
  {
    tag: "{{#key?}}…{{/key}}",
    meaning: "Same as {{#key}}, but doesn't fail the send if missing.",
  },
  {
    tag: "{{^key}}…{{/key}}",
    meaning: "Renders only if the value is missing or empty.",
  },
  {
    tag: "{{.}}",
    meaning: "The current item, inside a list of plain strings.",
  },
];

const LOOP_SNIPPET = `<table>
  {{#items}}
    <tr>
      <td>{{label}}</td>
      <td>{{currency}}{{price}}</td>
    </tr>
  {{/items}}
</table>
{{^items}}
  <p>Nothing to show yet.</p>
{{/items}}`;

const MULTILINE_SNIPPET = `<div style="white-space: pre-line">
  {{message}}
</div>`;

function SyntaxCard() {
  const [open, setOpen] = useState(false);
  return (
    <section className="pt-card overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-start justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-bg-subtle"
      >
        <div className="min-w-0">
          <h2 className="inline-flex items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] text-text-primary">
            <BookOpen size={15} className="text-text-secondary" />
            Syntax &amp; styling
          </h2>
          <p className="mt-0.5 text-[13px] text-text-secondary">
            Every tag you can use, and the styles worth knowing about.
          </p>
        </div>
        <ChevronDown
          size={16}
          className={cn(
            "shrink-0 text-text-tertiary transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div className="space-y-5 border-t border-border px-5 py-5">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <tbody>
                {SYNTAX_ROWS.map((row) => (
                  <tr
                    key={row.tag}
                    className="border-b border-border-subtle last:border-0"
                  >
                    <td className="whitespace-nowrap py-2 pr-4 align-top">
                      <code className="font-code rounded-md bg-bg-muted px-1.5 py-0.5 text-xs text-text-primary">
                        {row.tag}
                      </code>
                    </td>
                    <td className="py-2 text-text-secondary">{row.meaning}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <Field
            label="Lists and empty states"
            hint="Names inside a section match the item first, then fall back to the top level — so {{currency}} can live outside {{#items}}."
          >
            <CodeBlock value={LOOP_SNIPPET} />
          </Field>

          <Field
            label="Multi-line values"
            hint="HTML collapses newlines to spaces. Use {{message|nl2br}}, or keep the line breaks with a style on the wrapping block."
          >
            <CodeBlock value={MULTILINE_SNIPPET} />
          </Field>

          <div className="rounded-xl border border-warning-border bg-warning-bg px-3.5 py-3 text-[13px] text-text-primary">
            <strong className="font-semibold text-warning">
              Escaped by default.
            </strong>{" "}
            A value containing HTML renders as visible text, so it can't
            introduce tags into an email signed by your domain. Use{" "}
            <code className="font-code rounded bg-card/60 px-1">
              {`{{{key}}}`}
            </code>{" "}
            only for HTML your own code produced.
            <div className="mt-1.5">
              Escaping covers <code className="font-code">{`& < > " '`}</code>{" "}
              only — it is not a URL check. Keep every attribute quoted (
              <code className="font-code">{`href="{{url}}"`}</code>, never{" "}
              <code className="font-code">{`href={{url}}`}</code>), and don't
              put an untrusted value in an{" "}
              <code className="font-code">href</code> without checking its
              scheme: <code className="font-code">javascript:</code> passes
              through.
            </div>
          </div>

          <div className="rounded-xl border border-border bg-bg-subtle px-3.5 py-3 text-[13px] text-text-secondary">
            <strong className="font-semibold text-text-primary">
              Adding a variable affects live senders.
            </strong>{" "}
            A new{" "}
            <code className="font-code rounded bg-bg-muted px-1">{`{{key}}`}</code>{" "}
            takes effect the moment you save, and callers that don't send it
            start failing with 400. Deploy the caller first, or mark it optional
            with{" "}
            <code className="font-code rounded bg-bg-muted px-1">{`{{key?}}`}</code>
            .
          </div>
        </div>
      )}
    </section>
  );
}

/* ----------------------------- API reference card ----------------------------- */

function ApiReferenceCard({
  slug,
  analysis,
}: {
  slug: string;
  analysis: TemplateAnalysis;
}) {
  const [open, setOpen] = useState(false);
  const variables = analysis.required;

  // A required section name takes an ARRAY of items, not a string. Emitting
  // `"items": "<items>"` here would have the reader send a scalar, which
  // passes validation and then renders one row with every field blank — the
  // send succeeds and the email is silently wrong. (A required section is
  // always non-inverted; an inverted one is optional by definition.)
  const sectionsByName = new Map(analysis.sections.map((s) => [s.name, s]));
  const varsObject = variables.reduce(
    (acc, v) => {
      const section = sectionsByName.get(v);
      acc[v] = section
        ? [
            Object.fromEntries(
              section.variables.map((inner) => [inner, `<${inner}>`]),
            ),
          ]
        : `<${v}>`;
      return acc;
    },
    {} as Record<string, unknown>,
  );

  const curlBody = JSON.stringify(
    {
      to: "recipient@example.com",
      ...(variables.length > 0 ? { variables: varsObject } : {}),
    },
    null,
    2,
  );

  const endpoint = `${typeof window !== "undefined" ? window.location.origin : ""}/api/email-templates/${slug || "<slug>"}/send`;
  const curlCommand = `curl -X POST ${endpoint} \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <your-api-key>" \\
  -d '${curlBody}'`;

  const errorBody = JSON.stringify(
    {
      error: "Missing required template variables",
      missingVariables: variables.length > 0 ? [variables[0]] : [],
      requiredVariables: variables,
    },
    null,
    2,
  );

  return (
    <section className="pt-card overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-start justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-bg-subtle"
      >
        <div className="min-w-0">
          <h2 className="inline-flex items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] text-text-primary">
            <Code2 size={15} className="text-text-secondary" />
            Send via API
          </h2>
          <p className="mt-0.5 text-[13px] text-text-secondary">
            Trigger this template from your backend with a single authenticated
            POST.
          </p>
        </div>
        <ChevronDown
          size={16}
          className={cn(
            "shrink-0 text-text-tertiary transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div className="space-y-5 border-t border-border px-5 py-5">
          <Field label="Endpoint" hint="POST to this URL with a JSON body.">
            <CodeBlock value={`POST ${endpoint}`} oneLine />
          </Field>

          {variables.length > 0 && (
            <Field
              label="Required variables"
              hint="All variables must be provided in the request body or the API returns 400."
            >
              <div className="flex flex-wrap gap-1.5">
                {variables.map((v) => (
                  <code
                    key={v}
                    className="pt-chip accent font-code !font-medium"
                  >
                    {chipLabel(v, analysis)}
                  </code>
                ))}
              </div>
            </Field>
          )}

          <Field label="Example request">
            <CodeBlock value={curlCommand} />
          </Field>

          <Field label="Error response (400)">
            <CodeBlock value={errorBody} />
          </Field>
        </div>
      )}
    </section>
  );
}
