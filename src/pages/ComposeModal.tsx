import {
  beginSend,
  finishSend,
  forgetSendKey,
  sendKeyProblem,
} from "@/lib/send-key";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  useRef,
} from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Check, PenSquare, Send, Trash2, X } from "lucide-react";
import TiptapEditor from "@/components/TiptapEditor";
import SavedRepliesButton from "@/components/saved-replies/SavedRepliesButton";
import { useSavedReplies } from "@/components/saved-replies/useSavedReplies";
import CcInput, { useCc } from "@/components/CcInput";
import {
  TrayMaximizeButton,
  TrayMetaRow,
  trayContentClass,
} from "@/components/Tray";
import {
  replyToEmail,
  sendEmail,
  fetchEmail,
  fetchStats,
  type CcEntry,
  type Email,
  type SentDraft,
  type EmailTemplate,
} from "@/lib/api";
import RecipientInput from "@/components/RecipientInput";
import { TemplatePicker, TemplateVarsBar } from "@/components/ComposeTemplates";
import { answerOf, sendWithUndo } from "@/lib/undo-send";
import { useCommonSettings } from "@/lib/default-layout-settings";
import { useDraftAutosave } from "@/lib/use-draft-autosave";
import { useCopyOwner } from "@/lib/use-copy-owner";
import { dropSending, keepSending, sameCc } from "@/lib/draft-copy";
import { returnText, takeFiles, type UnsentText } from "@/lib/unsent-text";
import {
  endForward,
  forwardFailure,
  forwardKey,
  forwardRecipients,
  isForward,
  sendForward,
} from "@/lib/forward-send";
import { replySubject } from "@/lib/subject";
import { dispatchEmailSent } from "@/lib/email-events";
import {
  ATTACHMENT_CAP_BYTES,
  NO_INBOX,
  isAsOpened,
  sendProblem,
  subjectIsMeant,
  type ComposeField,
  type SendProblem,
} from "@/lib/compose-check";
import { getFromLabel } from "@/lib/format";
import { sanitizeEmailHtml } from "@/lib/sanitize-html";
import MailHtml from "@/components/MailHtml";
import AttachmentPicker from "@/components/AttachmentPicker";
import SendingPausedNotice from "@/components/SendingPausedNotice";
import AttachmentChips from "@/components/AttachmentChips";

const FIELDS: Record<ComposeField | "subject", string> = {
  subject: "#compose-subject",
  to: "#compose-to",
  cc: '[data-testid="compose-cc-input"]',
  body: '[data-testid="compose-body"] .ProseMirror',
  files: '[data-testid="compose-body"] [data-remove-attachment]',
};
function focusField(field: keyof typeof FIELDS) {
  document.querySelector<HTMLElement>(FIELDS[field])?.focus();
}

/** Puts the person back in the open compose window. */
export function focusCompose() {
  const to = document.querySelector<HTMLInputElement>(FIELDS.to);
  focusField(to?.value ? "body" : "to");
}

/**
 * Optional seed values applied when the compose drawer opens. Used by
 * the chat-mode "open in compose" handoff so a user can switch from
 * the bottom-of-thread quick reply to the full editor without losing
 * context (sender, recipient, CC roster, subject).
 *
 * Any field omitted falls back to the drawer's regular default —
 * `from` defaults to the user's first inbox; `to`/`cc`/`subject`/`bodyHtml`
 * default to empty.
 */
export interface ComposePrefill {
  from?: string;
  to?: string;
  cc?: CcEntry[];
  subject?: string;
  bodyHtml?: string;
  /** Plain-text part to go with bodyHtml (an undone send reopens with it). */
  bodyText?: string;
  /** Attachments (an undone or failed send reopens with them). */
  files?: File[];
  /**
   * This is a reply to that message, moved here from its conversation: who it
   * goes to and its subject are the reply's. `contextKey` is its draft slot.
   */
  replyTo?: { emailId: string; recipient: "reply_to" | "sender" };
  /** Shown in the footer, e.g. why the last send failed. */
  error?: string;
  /** Somebody wrote this, here or elsewhere: it is kept, with its draft. */
  text?: UnsentText;
  /** The assistant wrote this: closed unread, it is a draft all the same. */
  written?: boolean;
}

/** Where a reply goes: the saved To tells which of the two it is. */
function replyAddresses(
  email: Email | null,
  savedTo: string | undefined,
): { to: string; recipient: "reply_to" | "sender" } {
  const sender =
    (email?.type === "sent" ? email.toAddress : email?.fromAddress) ?? "";
  const others = (email?.replyRecipients ?? []).map((r) => r.email);
  const follows =
    others.length > 0 &&
    (!savedTo || (savedTo === others[0] && savedTo !== sender));
  return follows
    ? { to: others.join(", "), recipient: "reply_to" }
    : { to: sender, recipient: "sender" };
}

interface ComposeModalProps {
  open: boolean;
  onClose: () => void;
  prefill?: ComposePrefill | null;
  /** Draft slot of this window ("compose" unless the caller names one). */
  contextKey?: string;
  /**
   * Reopen the composer with this content. Undo Send needs it: the
   * composer closes as soon as Send is pressed and comes back on Undo or
   * when the send fails. Without it, sends go out at once (no Undo).
   */
  onReopen?: (prefill: ComposePrefill, contextKey?: string) => void;
}

/**
 * Compose drawer — opens from the right edge to match ReplyComposer.
 * Single "Freeform" mode for now (no template support); structurally
 * mirrors the reply experience so the two feel like the same component.
 */
export default function ComposeModal({
  open,
  onClose,
  prefill,
  contextKey = "compose",
  onReopen,
}: ComposeModalProps) {
  const [{ undoSendSeconds }] = useCommonSettings();
  const [to, setTo] = useState("");
  const [fromAddress, setFromAddress] = useState("");
  const [cc, setCc, ccInput] = useCc();
  const [recipients, setRecipients] = useState<string[]>([]);
  const [inboxesLoaded, setInboxesLoaded] = useState(false);
  const noInbox = inboxesLoaded && recipients.length === 0;
  const [senderIdentities, setSenderIdentities] = useState<
    Array<{
      email: string;
      displayName: string | null;
      signatureHtml: string | null;
    }>
  >([]);
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  // Plain-text rendering of the editor, kept in lockstep with bodyHtml so the
  // outgoing mail ships a `text/plain` part — same shape the reply composers
  // send. Also what the chat feed keys off to render a normal bubble rather
  // than the HTML preview card.
  const [bodyText, setBodyText] = useState("");
  // The prefill of the text on screen: while the window closes or takes another
  // text, the props are the next one's already.
  const openPrefill = useRef(prefill);
  const shown = openPrefill.current;
  // A draft can be a reply too. The message it answers says who it goes to.
  const [answers, setAnswers] = useState<{
    emailId: string;
    /** The saved To: a reply can go to the sender or follow the Reply-To. */
    to: string;
  } | null>(null);
  const [original, setOriginal] = useState<Email | null>(null);
  const answersId = shown?.replyTo ? undefined : answers?.emailId;
  useEffect(() => {
    if (!answersId) return;
    let stale = false;
    fetchEmail(answersId).then(
      (email) => {
        if (!stale) setOriginal(email);
      },
      () => {
        if (!stale)
          setError(
            "The message this replies to could not be loaded. Close this window and open the draft again.",
          );
      },
    );
    return () => {
      stale = true;
    };
  }, [answersId]);
  const goesTo = replyAddresses(
    original?.id === answersId ? original : null,
    answers?.to,
  );
  const replyTo =
    shown?.replyTo ??
    (answersId ? { emailId: answersId, recipient: goesTo.recipient } : null);
  useEffect(() => {
    if (!answersId || original?.id !== answersId) return;
    setTo(goesTo.to);
    setSubject((current) => current || replySubject(original.subject));
  }, [answersId, original, goesTo.to]);
  // Tracked separately from the body so swapping `From` mid-compose can swap
  // the signature without stomping on what the user has typed.
  const [signatureHtml, setSignatureHtml] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  // Why the last press on Send did nothing.
  const [problem, setProblem] = useState<SendProblem | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  // Compact tray vs. full-viewport. Toggled by the maximize button in
  // the header; reset every time the drawer reopens.
  const [fullscreen, setFullscreen] = useState(false);
  // Recipient chosen from suggestions (its name prefills template fields).
  const [toPerson, setToPerson] = useState<{
    email: string;
    name: string | null;
  } | null>(null);
  // To can also change without a pick (a prefill, a restored draft): the
  // person counts only while To still holds their address.
  const recipient =
    toPerson?.email === to ? toPerson : { email: to, name: null };
  const [pendingTemplate, setPendingTemplate] = useState<EmailTemplate | null>(
    null,
  );
  // While the To suggestions show, Esc closes them, not the window.
  const [suggesting, setSuggesting] = useState(false);
  const onSuggestingChange = useCallback((v: boolean) => setSuggesting(v), []);

  const savedReplies = useSavedReplies({
    inbox: fromAddress,
    inboxName: senderIdentities.find((s) => s.email === fromAddress)
      ?.displayName,
    customer: recipient,
  });

  // Domains we own — used for the lime/neutral CC chip color.
  const internalDomains = useMemo(() => {
    const set = new Set<string>();
    for (const s of senderIdentities) {
      const at = s.email.lastIndexOf("@");
      if (at >= 0) set.add(s.email.slice(at + 1).toLowerCase());
    }
    return Array.from(set);
  }, [senderIdentities]);

  // TipTap emits "<p></p>" for an empty editor — treat that as empty.
  const bodyIsEmpty = !bodyHtml || bodyHtml === "<p></p>";

  const message = {
    to,
    cc,
    bodyHtml,
    attachmentBytes: files.reduce((s, f) => s + f.size, 0),
  };
  // A forward can go to several people.
  const findProblem = () =>
    (isForward(null, contextKey) ? forwardRecipients(to) : [])
      .map((each) => sendProblem({ ...message, to: each }))
      .find(Boolean) ?? sendProblem(message);
  // It goes once its field is right.
  const problemText =
    problem && findProblem()?.field === problem.field ? problem.text : "";

  // Sanitize the signature once per change, then reuse for both the
  // preview pane and the outbound concatenation. The server also
  // sanitizes on write — this is defense-in-depth for browser
  // execution paths (preview pane uses dangerouslySetInnerHTML).
  const safeSignatureHtml = useMemo(
    () => (signatureHtml ? sanitizeEmailHtml(signatureHtml) : null),
    [signatureHtml],
  );

  // A sender was chosen or a file attached since the window opened.
  const touched = useRef(false);

  // What had focus when the window opened, before the window takes it.
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement;
  }, [open]);

  // Another draft can be opened while one is open (contextKey changes): the
  // window then starts over, as if it had been closed in between. This stands
  // above useDraftAutosave, whose effects save the old draft and restore the
  // new one.
  // The same goes for another text in the same slot (a new prefill).
  const openKey = useRef<string | null>(null);
  // Remounts the fields: they hold half-typed text and the editor's undo.
  const [windowId, setWindowId] = useState(0);
  useEffect(() => {
    const switched =
      open &&
      openKey.current !== null &&
      (openKey.current !== contextKey || openPrefill.current !== prefill);
    openKey.current = open ? contextKey : null;
    openPrefill.current = prefill;
    let stale = false;
    touched.current = false;
    if (switched) {
      setWindowId((n) => n + 1);
      // The old draft's sender must not become this one's.
      const want = prefill?.from;
      setFromAddress(
        want && recipients.includes(want) ? want : (recipients[0] ?? ""),
      );
      setFullscreen(false);
      setPendingTemplate(null);
      setToPerson(null);
      setSuggesting(false);
    }
    if (open) {
      fetchStats().then((stats) => {
        if (stale) return;
        setRecipients(stats.recipients);
        setInboxesLoaded(true);
        setSenderIdentities(stats.senderIdentities ?? []);
        // Prefill `from` wins; otherwise keep whatever is already set (sticky
        // from last open, or a restored draft's sender that landed before
        // this response); finally fall back to the first inbox.
        const want = prefill?.from;
        if (want && stats.recipients.includes(want)) {
          setFromAddress(want);
        } else if (stats.recipients.length > 0) {
          setFromAddress((current) => current || stats.recipients[0]);
        }
      });
      // Apply any seeded values up front. Fields the caller didn't
      // specify stay empty — same as a fresh "Compose" click.
      setTo(prefill?.to ?? "");
      setCc(prefill?.cc ?? []);
      setSubject(prefill?.subject ?? "");
      setBodyHtml(prefill?.bodyHtml ?? "");
      setBodyText(prefill?.bodyText ?? "");
      setFiles(prefill?.files ?? takeFiles(contextKey));
      setError(prefill?.error ?? "");
      setAnswers(
        contextKey.startsWith("reply:")
          ? { emailId: contextKey.slice("reply:".length), to: "" }
          : null,
      );
      setProblem(null);
    } else {
      setAnswers(null);
      setTo("");
      setCc([]);
      setSubject("");
      setBodyHtml("");
      setBodyText("");
      setSignatureHtml(null);
      setError("");
      setFullscreen(false);
      setFiles([]);
      setPendingTemplate(null);
      setToPerson(null);
    }
    return () => {
      stale = true;
    };
    // We intentionally don't track `fromAddress` here — it's only used
    // as a sticky fallback above, not as a trigger to re-run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefill, contextKey]);

  // Whenever the From inbox or the loaded identity list changes, swap the
  // signature trail to match. Stays a separate state slot so the user's
  // typed body never gets clobbered.
  useEffect(() => {
    if (!fromAddress) {
      setSignatureHtml(null);
      return;
    }
    const match = senderIdentities.find((s) => s.email === fromAddress);
    setSignatureHtml(match?.signatureHtml ?? null);
  }, [fromAddress, senderIdentities]);

  function addFiles(added: File[]) {
    touched.current = true;
    setFiles((prev) => [...prev, ...added]);
  }

  const sendContext = `send:${contextKey}`;
  // Closing the window, or opening another text in it, ends this message: the
  // next one gets a new key. Nothing else does: after a reload the window
  // starts closed, and a retry from the restored draft must keep the key. A
  // send held for Undo or in flight
  // keeps its key through the close (the window closes as soon as Send is
  // pressed); only its own success or Undo forgets it. This stands above
  // useDraftAutosave too, which gives a text that comes back its key again.
  useEffect(() => {
    if (open) return () => forgetSendKey(sendContext);
  }, [open, sendContext, prefill]);

  // Autosave a "half-written" draft so it survives closing the composer.
  // Restore only on a plain open — an explicit prefill (e.g. the chat
  // "open in compose" handoff) should win over a stale draft.
  // A reply opens with its people and its subject.
  const ccChanged = !sameCc(cc, shown?.cc);
  const composeIsEmpty =
    bodyIsEmpty &&
    (replyTo
      ? !ccChanged || cc.length === 0
      : !to.trim() && !subject.trim() && cc.length === 0);
  const hasPrefill = !!(
    prefill &&
    (prefill.replyTo
      ? prefill.bodyHtml
      : prefill.to ||
        prefill.subject ||
        prefill.bodyHtml ||
        (prefill.cc && prefill.cc.length > 0))
  );
  const copyOwner = useCopyOwner();
  const untouched =
    !!shown &&
    !shown.text &&
    !shown.written &&
    !touched.current &&
    isAsOpened({ to, cc, subject, bodyHtml }, shown);
  const draftValues = {
    fromAddress,
    // One address says which way a reply goes.
    to: replyTo ? (to || (answers?.to ?? "")).split(", ")[0] : to,
    cc,
    subject,
    bodyHtml,
    bodyText,
    ...(replyTo ? { replyToEmailId: replyTo.emailId } : {}),
  };
  const {
    clear: clearDraft,
    holdForSend,
    closeAndKeep: closeDraft,
    discard: discardDraft,
    status: draftStatus,
  } = useDraftAutosave({
    contextKey,
    enabled: open,
    // Nobody wrote what it only opened with.
    isEmpty: composeIsEmpty || untouched,
    restore: open && !hasPrefill,
    text: prefill?.text,
    session: prefill,
    touched: () => touched.current || ccChanged,
    values: draftValues,
    onRestore: (draft, notice) => {
      if (notice) setError(notice);
      // The window opened with an empty To, and nothing was done in it yet.
      if (draft.toAddress && !to && document.activeElement?.id === "compose-to")
        focusField("body");
      if (draft.replyToEmailId)
        setAnswers({
          emailId: draft.replyToEmailId,
          to: draft.toAddress ?? "",
        });
      else if (draft.toAddress) setTo(draft.toAddress);
      if (draft.cc) setCc(draft.cc);
      if (draft.subject) setSubject(draft.subject);
      if (draft.bodyHtml) setBodyHtml(draft.bodyHtml);
      if (draft.bodyText) setBodyText(draft.bodyText);
      if (draft.fromAddress) setFromAddress(draft.fromAddress);
    },
  });

  /** Close, keep the draft, and say so once it is saved. */
  function closeAndKeep() {
    closeDraft({ close: onClose, problem: setError, files: files.length });
  }

  function discard() {
    if (
      (!composeIsEmpty || files.length > 0) &&
      !window.confirm("Discard this draft?")
    )
      return;
    discardDraft({ close: onClose, problem: setError });
  }

  function handleSend() {
    if (sending || noInbox) return;
    const found = findProblem();
    setProblem(found);
    if (found) return focusField(found.field);
    if (!replyTo && !subjectIsMeant(subject)) return focusField("subject");
    setError("");
    // Concatenate the typed body + auto-attached signature on send.
    // The signature is wrapped in `data-signature` so the chat-feed
    // toggle can strip it back out cleanly.
    // Use the sanitized signature — even the outbound payload that
    // never touches the browser DOM gets the cleaned version.
    const finalBody = safeSignatureHtml
      ? `${bodyHtml}<div data-signature>${safeSignatureHtml}</div>`
      : bodyHtml;
    const payload = {
      fromAddress,
      ...(cc.length > 0 ? { cc } : {}),
      bodyHtml: finalBody,
      ...(bodyText.trim() ? { bodyText } : {}),
      ...(files.length > 0 ? { files: files.map((file) => ({ file })) } : {}),
    };
    // What the composer reopens with on Undo or on failure.
    const snapshot: ComposePrefill = {
      from: fromAddress,
      to,
      cc,
      subject,
      bodyHtml,
      bodyText,
      files,
      replyTo: replyTo ?? undefined,
    };
    const failure =
      "Couldn't send. Your message is still here. Check the address and your connection, then send again.";
    // Pressing Send freezes the message and claims its key: every attempt
    // of this message carries it, so a retry can't send it twice.
    const context = sendContext;
    const idempotencyKey = beginSend(context);
    const draftKey = contextKey;
    const author = copyOwner?.userId;
    const forwardTo =
      !replyTo && isForward(copyOwner, contextKey, idempotencyKey)
        ? forwardRecipients(to)
        : null;

    const deliver = async (draft?: SentDraft) => {
      const sent = { ...payload, idempotencyKey, draft, author };
      if (replyTo)
        await replyToEmail(replyTo.emailId, {
          ...sent,
          recipient: replyTo.recipient,
        });
      else if (forwardTo)
        await sendForward(copyOwner, idempotencyKey, forwardTo, {
          ...sent,
          subject,
        });
      else await sendEmail({ ...sent, to, subject });
    };
    const origin = replyTo ? "reply" : "compose";

    if (!onReopen) {
      // No way to bring the composer back: send in place, as before.
      setSending(true);
      keepSending(copyOwner, idempotencyKey, draftKey, draftValues);
      answerOf(() => deliver())
        .then(() => {
          finishSend(context, idempotencyKey, "sent");
          endForward(idempotencyKey);
          dropSending(copyOwner, idempotencyKey);
          dispatchEmailSent({ fromAddress, to, origin });
          clearDraft().catch(() => {});
          setFiles([]);
          onClose();
        })
        .catch((sendError) => {
          finishSend(context, idempotencyKey, "failed");
          // The window never closed: its autosave keeps the text.
          dropSending(copyOwner, idempotencyKey);
          setError(sendKeyProblem(sendError, context) ?? failure);
        })
        .finally(() => setSending(false));
      return;
    }

    // Undo Send: the composer closes at once without saving the message
    // over its draft (a new message must not reopen it), the saved draft is
    // kept until the message goes, and Undo reopens it from the snapshot.
    const hold = holdForSend(idempotencyKey, {
      ...(forwardTo
        ? { lastKey: forwardKey(idempotencyKey, forwardTo.at(-1)!) }
        : {}),
    });
    onClose();
    sendWithUndo({
      seconds: undoSendSeconds,
      label: "Sending…",
      send: async () => deliver(await hold.draft()),
      onUndo: () => {
        finishSend(context, idempotencyKey, "undone");
        endForward(idempotencyKey);
        hold.release();
        const text = returnText(
          copyOwner,
          idempotencyKey,
          draftKey,
          draftValues,
          "undone",
        );
        onReopen({ ...snapshot, text }, draftKey);
      },
      onSent: () => {
        finishSend(context, idempotencyKey, "sent");
        endForward(idempotencyKey);
        dropSending(copyOwner, idempotencyKey);
        dispatchEmailSent({ fromAddress, to, origin });
        // The message went out: drop its draft, unless a newer draft (the
        // composer open right now, say) took the slot meanwhile.
        void hold.deleteIfUnchanged();
      },
      onError: (sendError) => {
        // The message comes back with the same key, so sending it again
        // cannot send it twice.
        finishSend(context, idempotencyKey, "failed");
        hold.release();
        const text = returnText(
          copyOwner,
          idempotencyKey,
          draftKey,
          draftValues,
          forwardFailure(idempotencyKey, sendError),
        );
        const error = sendKeyProblem(sendError, context) ?? failure;
        onReopen({ ...snapshot, text, error }, draftKey);
      },
    });
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSend();
    }
  }

  if (!open) return null;

  return (
    // Non-modal tray (Gmail-style): the inbox stays clickable behind the
    // compose window, only the close button or Esc dismisses, and the
    // tray is anchored to the bottom-right.
    <DialogPrimitive.Root
      key={windowId}
      open
      modal={false}
      onOpenChange={(v) => !v && closeAndKeep()}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="tray-overlay fixed inset-0 z-50" />
        <DialogPrimitive.Content
          onKeyDown={handleKeyDown}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            focusField(to || prefill?.to ? "body" : "to");
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            // Not when another draft took the window over, or the user is
            // already somewhere else on the page.
            if (openKey.current !== null) return;
            if (document.activeElement !== document.body) return;
            if (opener.current instanceof HTMLElement) opener.current.focus();
          }}
          onEscapeKeyDown={(e) => {
            if (suggesting) e.preventDefault();
          }}
          onInteractOutside={(e) => e.preventDefault()}
          onPointerDownOutside={(e) => e.preventDefault()}
          className={trayContentClass({ fullscreen, width: "compose" })}
        >
          {/* Slim single-row header — title + max/close. */}
          <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-2.5 pl-4">
            <div className="flex min-w-0 items-center gap-2">
              <PenSquare
                size={15}
                className="shrink-0 text-text-secondary"
                aria-hidden
              />
              <DialogPrimitive.Title className="truncate text-sm font-semibold text-text-primary">
                {[replyTo ? "Reply" : "New message", to]
                  .filter(Boolean)
                  .join(" · ")}
              </DialogPrimitive.Title>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <TrayMaximizeButton
                fullscreen={fullscreen}
                onToggle={() => setFullscreen((v) => !v)}
              />
              <DialogPrimitive.Close
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                aria-label="Close"
              >
                <X size={14} />
              </DialogPrimitive.Close>
            </div>
          </div>

          {/* Compact metadata: From / To / Cc / Subject. Each field is
              a single inline row with no grid label column — keeps the
              chrome closer to ~150px so the body has more room. */}
          <div
            className="shrink-0 divide-y divide-border-subtle border-b border-border bg-card"
            data-testid="compose-metadata"
          >
            <TrayMetaRow label="From" htmlFor="compose-from">
              <select
                id="compose-from"
                value={fromAddress}
                onChange={(e) => {
                  touched.current = true;
                  setFromAddress(e.target.value);
                }}
                required
                className="w-full bg-transparent py-2.5 pr-3 text-sm text-text-primary outline-none"
              >
                {recipients.map((r) => (
                  <option key={r} value={r}>
                    {getFromLabel(r, senderIdentities)}
                  </option>
                ))}
              </select>
            </TrayMetaRow>
            <TrayMetaRow label="To" htmlFor="compose-to">
              {replyTo ? (
                <input
                  id="compose-to"
                  value={to}
                  readOnly
                  className="w-full bg-transparent py-2.5 pr-3 text-sm text-text-primary outline-none"
                />
              ) : (
                <RecipientInput
                  id="compose-to"
                  value={to}
                  onChange={setTo}
                  onPick={setToPerson}
                  onSuggestionsOpenChange={onSuggestingChange}
                  placeholder="recipient@example.com"
                  className="w-full bg-transparent py-2.5 pr-3 text-sm text-text-primary outline-none placeholder:text-text-tertiary"
                />
              )}
            </TrayMetaRow>
            <TrayMetaRow label="Cc">
              <CcInput
                {...ccInput}
                internalDomains={internalDomains}
                testId="compose-cc-input"
              />
            </TrayMetaRow>
            <TrayMetaRow label="Subject" htmlFor="compose-subject">
              <input
                id="compose-subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                readOnly={!!replyTo}
                required
                placeholder="What's it about?"
                aria-label="Subject"
                className="w-full bg-transparent py-2.5 pr-3 text-sm text-text-primary outline-none placeholder:text-text-tertiary"
              />
            </TrayMetaRow>
          </div>

          {pendingTemplate && (
            <TemplateVarsBar
              key={pendingTemplate.id}
              template={pendingTemplate}
              recipient={recipient}
              onCancel={() => setPendingTemplate(null)}
              onApply={(r) => {
                if (!replyTo) setSubject(r.subject);
                setBodyHtml(r.bodyHtml);
                setPendingTemplate(null);
                // Keep focus in the tray (so ⌘Enter still sends): move it
                // to the message once the editor has the new content.
                window.setTimeout(() => {
                  document
                    .querySelector<HTMLElement>(
                      '[data-testid="compose-body"] .ProseMirror',
                    )
                    ?.focus();
                }, 60);
              }}
            />
          )}

          {/* Body — no min-height, just flex-1 so the editor fills the
              tray. The smooth-scroll wrapper keeps long drafts scrollable. */}
          <div
            className="smooth-scroll flex min-h-0 flex-1 flex-col overflow-y-auto bg-card px-4 py-3 sm:px-5"
            data-testid="compose-body"
          >
            <AttachmentPicker
              enableDragDrop
              buttonClassName="hidden"
              onFilesAdded={addFiles}
            >
              <TiptapEditor
                content={bodyHtml}
                onUpdate={(html, text) => {
                  setBodyHtml(html);
                  setBodyText(text);
                }}
                savedReplies={savedReplies}
              />
              <AttachmentChips
                files={files}
                capBytes={ATTACHMENT_CAP_BYTES}
                onRemove={(idx) =>
                  setFiles((prev) => prev.filter((_, i) => i !== idx))
                }
              />
              {safeSignatureHtml && (
                <MailHtml
                  data-signature
                  data-testid="compose-signature-preview"
                  className="mt-4 border-t border-border-subtle pt-3 text-text-secondary opacity-80"
                  // Read-only signature preview. Auto-attached at send time;
                  // edited via the admin Inboxes page rather than inline.
                  // Pre-sanitized via sanitizeEmailHtml — see safeSignatureHtml.
                  html={safeSignatureHtml}
                />
              )}
            </AttachmentPicker>
          </div>

          <SendingPausedNotice className="border-t border-border bg-card px-4 pt-2 sm:px-5" />
          {/* On a line of its own: a phone's footer has no room for it. */}
          {[error, noInbox ? NO_INBOX : problemText]
            .filter(Boolean)
            .map((text) => (
              <p
                key={text}
                role="alert"
                className="shrink-0 break-words bg-card px-4 pb-2 text-xs text-destructive sm:px-5"
              >
                {text}
              </p>
            ))}
          {/* Slim footer — single row, just send + cancel + hint. */}
          <div
            className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-card px-4 pt-2.5 sm:px-5"
            style={{
              paddingBottom: "max(0.625rem, env(safe-area-inset-bottom))",
            }}
          >
            <div className="min-w-0 text-xs text-text-tertiary">
              <div className="truncate">
                <span className="flex items-center gap-3">
                  <span
                    aria-live="polite"
                    className="inline-flex items-center gap-1"
                  >
                    {draftStatus === "saving" && "Saving draft…"}
                    {draftStatus === "saved" && (
                      <>
                        <Check size={12} aria-hidden /> Draft saved
                      </>
                    )}
                    {draftStatus === "error" && (
                      <span className="text-warning">Draft not saved</span>
                    )}
                  </span>
                  <span className="hidden sm:inline">
                    <kbd className="rounded border border-border bg-bg-subtle px-1 font-sans text-[11px]">
                      ⌘
                    </kbd>
                    <kbd className="ml-1 rounded border border-border bg-bg-subtle px-1 font-sans text-[11px]">
                      Enter
                    </kbd>{" "}
                    to send
                  </span>
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <TemplatePicker
                onChoose={(t) => {
                  const replacing = subject.trim() || !bodyIsEmpty;
                  if (
                    replacing &&
                    !window.confirm(
                      "Replace the subject and message with this template?",
                    )
                  )
                    return;
                  setPendingTemplate(t);
                }}
              />
              <SavedRepliesButton replies={savedReplies} />
              <AttachmentPicker
                onFilesAdded={addFiles}
                buttonClassName="inline-flex h-9 w-9 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
              />
              <button
                type="button"
                onClick={discard}
                aria-label="Discard draft"
                title="Discard draft"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
              >
                <Trash2 size={15} />
              </button>
              <button
                type="button"
                onClick={closeAndKeep}
                // Tells it apart from the X above for a screen reader.
                aria-label="Close and keep draft"
                className="inline-flex h-9 items-center rounded-lg px-3 text-[13.5px] font-medium text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
              >
                Close
              </button>
              <button
                type="button"
                data-testid="compose-send-button"
                onClick={handleSend}
                disabled={sending || noInbox}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-accent px-4 text-[13.5px] font-medium text-accent-foreground shadow-card transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Send size={14} />
                {sending ? "Sending…" : "Send"}
              </button>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
