import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Paperclip, Send, Trash2, X } from "lucide-react";
import TiptapEditor from "@/components/TiptapEditor";
import SavedRepliesButton from "@/components/saved-replies/SavedRepliesButton";
import { useSavedReplies } from "@/components/saved-replies/useSavedReplies";
import CcInput, { useCc } from "@/components/CcInput";
import AttachmentPicker from "@/components/AttachmentPicker";
import AttachmentChips from "@/components/AttachmentChips";
import { sendEmail } from "@/lib/api";
import { sendWithUndo } from "@/lib/undo-send";
import {
  beginSend,
  finishSend,
  forgetSendKey,
  sendKeyProblem,
} from "@/lib/send-key";
import { useUndoSendSetting } from "./sendUndo";
import { useDraftAutosave } from "@/lib/use-draft-autosave";
import { useCopyOwner } from "@/lib/use-copy-owner";
import { dropSending } from "@/lib/draft-copy";
import { returnText } from "@/lib/unsent-text";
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
import { cn } from "@/lib/utils";
import type { ComposePrefill } from "@/pages/ComposeModal";
import { internalDomainsOf, useIdentities } from "./useConversation";
import { IconButton } from "./ui";

const FIELDS: Record<ComposeField | "subject", string> = {
  subject: ".ol-subject-input",
  to: "#ol-compose-to",
  cc: '[data-testid="ol-compose-cc"]',
  body: ".ol-compose-editor .ProseMirror",
  files: ".ol-compose-files [data-remove-attachment]",
};
function focusField(field: keyof typeof FIELDS) {
  document.querySelector<HTMLElement>(FIELDS[field])?.focus();
}

/** Puts the person back in the open new-mail form. */
export function focusCompose() {
  const to = document.querySelector<HTMLInputElement>(FIELDS.to);
  focusField(to?.value ? "body" : "to");
}

/**
 * Outlook new-mail form. Desktop: fills the reading pane. Mobile: a
 * full-screen sheet with the Send arrow in the header. Same send path,
 * draft autosave ("compose" context) and signature handling as the shared
 * ComposeModal.
 */
export default function ComposeForm({
  prefill,
  onClose,
  variant,
  initialFiles,
  initialError,
  onReopen,
  registerLeave,
}: {
  prefill: ComposePrefill | null;
  onClose: () => void;
  variant: "pane" | "mobile";
  /** Content restored after Undo send or a failed send. */
  initialFiles?: File[];
  initialError?: string;
  /** Reopen the composer with content (Undo send / send failure). */
  onReopen: (
    prefill: ComposePrefill,
    extras: { files?: File[]; error?: string },
  ) => void;
  /** Takes the way out of the form, for whatever else on the page closes it. */
  registerLeave?: (leave: (then?: () => void) => void) => () => void;
}) {
  const [undoSettings] = useUndoSendSetting();
  const { recipients, senderIdentities, loaded } = useIdentities();
  const noInbox = loaded && recipients.length === 0;
  const [fromAddress, setFromAddress] = useState("");
  const [to, setTo] = useState(prefill?.to ?? "");
  const [cc, setCc, ccInput] = useCc(prefill?.cc);
  const [showCc, setShowCc] = useState((prefill?.cc?.length ?? 0) > 0);
  const [subject, setSubject] = useState(prefill?.subject ?? "");
  const [bodyHtml, setBodyHtml] = useState(prefill?.bodyHtml ?? "");
  const [bodyText, setBodyText] = useState(prefill?.bodyText ?? "");
  const [files, setFiles] = useState<File[]>(initialFiles ?? []);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(initialError ?? "");
  // Why the last press on Send did nothing.
  const [problem, setProblem] = useState<SendProblem | null>(null);
  const toRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (fromAddress || recipients.length === 0) return;
    const want = prefill?.from;
    setFromAddress(want && recipients.includes(want) ? want : recipients[0]);
  }, [recipients, prefill, fromAddress]);

  useEffect(() => {
    if (!prefill?.to) toRef.current?.focus();
  }, [prefill]);

  const internalDomains = useMemo(
    () => internalDomainsOf(senderIdentities),
    [senderIdentities],
  );
  const signatureHtml = senderIdentities.find(
    (s) => s.email === fromAddress,
  )?.signatureHtml;
  const safeSignatureHtml = useMemo(
    () => (signatureHtml ? sanitizeEmailHtml(signatureHtml) : null),
    [signatureHtml],
  );

  const savedReplies = useSavedReplies({
    inbox: fromAddress,
    inboxName: senderIdentities.find((s) => s.email === fromAddress)
      ?.displayName,
    customer: { email: to },
  });

  const bodyIsEmpty = !bodyHtml || bodyHtml === "<p></p>";
  const isEmpty =
    !to.trim() && cc.length === 0 && !subject.trim() && bodyIsEmpty;
  const hasPrefill = !!(
    prefill &&
    (prefill.to || prefill.subject || prefill.bodyHtml || prefill.cc?.length)
  );
  const copyOwner = useCopyOwner();
  const draftValues = { fromAddress, to, cc, subject, bodyHtml, bodyText };
  // A sender was chosen or a file attached since the form opened.
  const touched = useRef(false);
  const {
    holdForSend,
    closeAndKeep: closeDraft,
    discard: discardDraft,
  } = useDraftAutosave({
    contextKey: "compose",
    enabled: true,
    // Nobody wrote what it only opened with.
    isEmpty:
      isEmpty ||
      (hasPrefill &&
        !prefill.text &&
        !prefill.written &&
        !touched.current &&
        isAsOpened(draftValues, prefill)),
    restore: !hasPrefill,
    text: prefill?.text,
    touched: () => touched.current,
    announce: true,
    values: draftValues,
    onRestore: (d, notice) => {
      if (notice) setError(notice);
      if (d.toAddress) setTo(d.toAddress);
      if (d.cc) {
        setCc(d.cc);
        setShowCc(d.cc.length > 0);
      }
      if (d.subject) setSubject(d.subject);
      if (d.bodyHtml) setBodyHtml(d.bodyHtml);
      if (d.bodyText) setBodyText(d.bodyText);
      if (d.fromAddress) setFromAddress(d.fromAddress);
    },
  });

  const message = {
    to,
    cc,
    bodyHtml,
    attachmentBytes: files.reduce((s, f) => s + f.size, 0),
  };
  // It goes once its field is right.
  const problemText =
    problem && sendProblem(message)?.field === problem.field
      ? problem.text
      : "";
  useEffect(() => () => forgetSendKey("send:compose"), []);

  function send() {
    if (sending || noInbox) return;
    const found = sendProblem(message);
    setProblem(found);
    if (found) return focusField(found.field);
    if (!subjectIsMeant(subject)) return focusField("subject");
    setSending(true);
    const finalBody = safeSignatureHtml
      ? `${bodyHtml}<div data-signature>${safeSignatureHtml}</div>`
      : bodyHtml;
    const snapshot: ComposePrefill = {
      from: fromAddress,
      to,
      cc,
      subject,
      bodyHtml,
      bodyText,
    };
    const held = files;
    const payload = {
      to: to.trim(),
      fromAddress,
      ...(cc.length ? { cc } : {}),
      subject,
      bodyHtml: finalBody,
      ...(bodyText.trim() ? { bodyText } : {}),
      ...(held.length ? { files: held.map((file) => ({ file })) } : {}),
    };
    const idempotencyKey = beginSend("send:compose");
    // Close at once without saving the message over its draft (a new
    // message must not reopen it); the saved draft is kept until it goes.
    const hold = holdForSend(idempotencyKey);
    onClose();
    sendWithUndo({
      seconds: undoSettings.undoSendSeconds,
      send: async () => {
        const draft = await hold.draft();
        await sendEmail({
          ...payload,
          idempotencyKey,
          draft,
          author: copyOwner?.userId,
        });
        dispatchEmailSent({ fromAddress, to: payload.to, origin: "compose" });
      },
      onUndo: () => {
        finishSend("send:compose", idempotencyKey, "undone");
        hold.release();
        const text = returnText(
          copyOwner,
          idempotencyKey,
          "compose",
          draftValues,
          "undone",
        );
        onReopen({ ...snapshot, text }, { files: held });
      },
      onSent: () => {
        finishSend("send:compose", idempotencyKey, "sent");
        dropSending(copyOwner, idempotencyKey);
        // Drop the draft, unless a newer one took the slot meanwhile.
        void hold.deleteIfUnchanged();
      },
      onError: (e) => {
        finishSend("send:compose", idempotencyKey, "failed");
        hold.release();
        const text = returnText(
          copyOwner,
          idempotencyKey,
          "compose",
          draftValues,
          { failed: e },
        );
        onReopen(
          { ...snapshot, text },
          {
            files: held,
            error:
              sendKeyProblem(e, "send:compose") ??
              (e instanceof Error ? e.message : "Message not sent"),
          },
        );
      },
    });
  }

  function discard() {
    if (
      (!isEmpty || files.length > 0) &&
      !window.confirm("Discard this draft?")
    )
      return;
    discardDraft({ close: onClose, problem: setError });
  }

  /**
   * Close, keep the draft, and say so once it is saved. `then` waits for it: it
   * does not happen while the text could be kept nowhere.
   */
  function closeAndKeep(then?: () => void) {
    closeDraft({
      close: () => {
        onClose();
        then?.();
      },
      problem: setError,
      files: files.length,
    });
  }
  // Every other way out of the form is this one too (see `leaveCompose`).
  const leave = useRef(closeAndKeep);
  leave.current = closeAndKeep;
  useEffect(
    () => registerLeave?.((then) => leave.current(then)),
    [registerLeave],
  );

  function addFiles(added: File[]) {
    touched.current = true;
    setFiles((prev) => [...prev, ...added]);
  }

  const fromPicker = recipients.length > 1 && (
    <label className="ol-field">
      <span className="ol-field-label">From</span>
      <span className="relative flex min-w-0 flex-1 items-center">
        <select
          value={fromAddress}
          onChange={(e) => {
            touched.current = true;
            setFromAddress(e.target.value);
          }}
          className="ol-field-select"
          aria-label="From"
        >
          {recipients.map((r) => (
            <option key={r} value={r}>
              {getFromLabel(r, senderIdentities)}
            </option>
          ))}
        </select>
        <ChevronDown
          size={14}
          className="pointer-events-none absolute right-2 text-text-secondary"
          aria-hidden
        />
      </span>
    </label>
  );

  const fields = (
    <div className="ol-compose-fields">
      {fromPicker}
      <div className="ol-field">
        <label htmlFor="ol-compose-to" className="ol-field-label ol-field-btn">
          To
        </label>
        <input
          id="ol-compose-to"
          ref={toRef}
          type="email"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className="ol-field-input"
          autoComplete="email"
        />
        {!showCc && (
          <button
            type="button"
            className="ol-link px-2 text-[13px]"
            onClick={() => setShowCc(true)}
          >
            Cc
          </button>
        )}
      </div>
      {showCc && (
        <div className="ol-field">
          <span className="ol-field-label ol-field-btn">Cc</span>
          <div className="min-w-0 flex-1">
            <CcInput
              {...ccInput}
              internalDomains={internalDomains}
              testId="ol-compose-cc"
            />
          </div>
        </div>
      )}
      <div className="ol-field">
        <input
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder="Add a subject"
          aria-label="Subject"
          className="ol-field-input ol-subject-input"
        />
      </div>
    </div>
  );

  const body = (
    <AttachmentPicker
      enableDragDrop
      buttonClassName="hidden"
      onFilesAdded={addFiles}
    >
      <div className="ol-compose-editor">
        <TiptapEditor
          content={bodyHtml}
          onUpdate={(html, text) => {
            setBodyHtml(html);
            setBodyText(text);
          }}
          placeholder="Write your message"
          savedReplies={savedReplies}
        />
      </div>
      <div className="ol-compose-files">
        <AttachmentChips
          files={files}
          capBytes={ATTACHMENT_CAP_BYTES}
          onRemove={(i) => setFiles((p) => p.filter((_, j) => j !== i))}
        />
      </div>
      {safeSignatureHtml && (
        <MailHtml
          data-signature
          className="mx-4 mt-3 border-t border-border pt-3 text-[13px] opacity-70"
          // Pre-sanitized via sanitizeEmailHtml.
          html={safeSignatureHtml}
        />
      )}
    </AttachmentPicker>
  );

  const errors = [error, noInbox ? NO_INBOX : problemText]
    .filter(Boolean)
    .map((text) => (
      <div key={text} role="alert" className="ol-error-bar">
        {text}
      </div>
    ));

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    }
  };

  if (variant === "mobile") {
    return (
      <div
        className="ol-m-sheet"
        role="dialog"
        aria-label="New message"
        onKeyDown={onKeyDown}
      >
        <header className="ol-m-sheet-head">
          <IconButton label="Close" size="lg" onClick={() => closeAndKeep()}>
            <X size={22} />
          </IconButton>
          <IconButton label="Discard" size="lg" onClick={discard}>
            <Trash2 size={20} />
          </IconButton>
          <h2 className="flex-1 text-center text-[17px] font-semibold text-text-primary">
            New message
          </h2>
          <SavedRepliesButton
            replies={savedReplies}
            className="ol-icon-btn ol-icon-btn-lg"
            iconSize={20}
          />
          <AttachmentPicker
            onFilesAdded={addFiles}
            buttonClassName="ol-icon-btn ol-icon-btn-lg"
            buttonLabel={<Paperclip size={20} />}
          />
          <IconButton
            label={sending ? "Sending" : "Send"}
            size="lg"
            onClick={() => void send()}
            className={cn("text-accent", (sending || noInbox) && "opacity-50")}
            disabled={noInbox}
          >
            <Send size={22} />
          </IconButton>
        </header>
        {errors}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {fields}
          {body}
        </div>
      </div>
    );
  }

  return (
    <div className="ol-compose" onKeyDown={onKeyDown}>
      <div className="ol-compose-bar">
        <button
          type="button"
          className="ol-btn-primary"
          onClick={() => void send()}
          disabled={sending || noInbox}
          data-testid="ol-compose-send"
        >
          <Send size={16} aria-hidden />
          {sending ? "Sending…" : "Send"}
        </button>
        <AttachmentPicker
          onFilesAdded={addFiles}
          buttonClassName="ol-btn-subtle"
          buttonLabel={
            <>
              <Paperclip size={16} aria-hidden /> Attach
            </>
          }
        />
        <SavedRepliesButton
          replies={savedReplies}
          className="ol-btn-subtle"
          align="start"
        />
        <button type="button" className="ol-btn-subtle" onClick={discard}>
          <Trash2 size={16} aria-hidden />
          Discard
        </button>
        <div className="flex-1" />
        <IconButton label="Close" onClick={() => closeAndKeep()}>
          <X size={18} />
        </IconButton>
      </div>
      {errors}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {fields}
        {body}
      </div>
    </div>
  );
}
