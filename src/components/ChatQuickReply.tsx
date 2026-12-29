import {
  beginSend,
  finishSend,
  forgetSendKey,
  resumeSend,
  sendKeyProblem,
} from "@/lib/send-key";
import {
  dropCopy,
  dropSending,
  hasSignedOut,
  keepCopy,
  mayHaveGone,
  readCopy,
  registerComposer,
  type ChatTarget,
  type CopyOwner,
} from "@/lib/draft-copy";
import {
  keepAsDraft,
  holdSlot,
  keepInTab,
  ownSlot,
  type UnsentText,
} from "@/lib/unsent-text";
import type { DraftValues } from "@/lib/use-draft-autosave";
import { useCopyOwner } from "@/lib/use-copy-owner";
import { useState, useRef, useEffect } from "react";
import { Maximize2 } from "lucide-react";
import { replyToEmail, sendEmail, type CcEntry } from "@/lib/api";
import { sendWithUndo } from "@/lib/undo-send";
import { useCommonSettings } from "@/lib/default-layout-settings";
import { dispatchEmailSent } from "@/lib/email-events";
import { NO_SUBJECT, plainSubject, replySubject } from "@/lib/subject";
import { serverErrorMessage } from "@/lib/error-message";
import AttachmentPicker from "@/components/AttachmentPicker";
import SendingPausedNotice from "@/components/SendingPausedNotice";
import AttachmentChips from "@/components/AttachmentChips";
import ReplyToHint from "@/components/ReplyToHint";
import { textareaBox } from "@/components/saved-replies/boxes";
import type { Customer } from "@/components/saved-replies/customer";
import SavedRepliesButton from "@/components/saved-replies/SavedRepliesButton";
import { useSavedReplies } from "@/components/saved-replies/useSavedReplies";

const ATTACHMENT_CAP_BYTES = 25 * 1024 * 1024;

interface ChatQuickReplyProps {
  inboxAddress: string; // From address, fixed to this section's inbox
  latestReceivedEmailId: string | null; // What we reply to; if null, send as new email
  /** Recipient address when no reply target exists; "" sends nothing. */
  personEmail: string;
  /** Subject of the message it answers or, with no reply target, goes on from. */
  subject?: string | null;
  /**
   * What names the conversation however its messages change; `personEmail` if
   * unset. Unsent text is kept under it.
   */
  conversationKey?: string;
  /**
   * CC list to carry over from the original message — chat bubbles
   * default to "reply-all" semantics so group conversations stay
   * group conversations. Should already be filtered to exclude this
   * section's own inbox address. Without a reply target, who the last sent
   * message was copied to.
   */
  replyCc?: CcEntry[];
  /**
   * Every address a reply to the target reaches when it follows its Reply-To
   * (the first is To, the others are copied); empty when replies simply go to
   * the sender. The reply follows it unless the user chooses the sender.
   */
  replyRecipients?: CcEntry[];
  /** Who the reply reaches when it goes to the sender; `personEmail` if unset. */
  customer?: Customer | null;
  onSent: () => void; // Refetch + scroll
  /**
   * Optional handoff to the global compose drawer. When provided, the
   * reply box renders an "open in compose" affordance — for replies
   * that need the full editor (different sender identity, CC a
   * teammate, attachments, custom subject).
   */
  onOpenCompose?: (text: MovedText) => void;
}

/** What the box hands to the full editor: from then on it is there only. */
export interface MovedText {
  values: DraftValues;
  files: File[];
  recipient: "reply_to" | "sender";
  target: ChatTarget;
  /** It may have been sent: it has a draft slot and a key already. */
  text: UnsentText | null;
}

// Wrap user-entered plain text into the minimal HTML the existing reply route
// requires (it 400s without bodyHtml or templateSlug).
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function plainTextToHtml(text: string): string {
  const lines = text.split(/\r?\n/);
  return lines
    .map((line) =>
      line.length === 0 ? "<p>&nbsp;</p>" : `<p>${escapeHtml(line)}</p>`,
    )
    .join("");
}

const withBody = (draft: DraftValues, bodyText: string): DraftValues => ({
  ...draft,
  bodyHtml: plainTextToHtml(bodyText),
  bodyText,
});

/** How long after the last key the text is kept in the tab. */
const KEEP_AFTER_MS = 300;

/**
 * What each closed box held, by user and conversation. The box takes it back
 * when that conversation opens again in this tab. The text is in the tab's
 * storage too, which survives a reload; attachments cannot be.
 */
const keptMessages = new Map<
  string,
  {
    written: string;
    files: File[];
    target: ChatTarget | null;
    /** Void once they sign out. */
    owner: CopyOwner | null;
  }
>();

function keptFor(key: string) {
  const kept = keptMessages.get(key);
  return kept && !hasSignedOut(kept.owner) ? kept : undefined;
}

export default function ChatQuickReply({
  inboxAddress,
  latestReceivedEmailId,
  personEmail,
  subject,
  conversationKey = personEmail,
  replyCc,
  replyRecipients = [],
  customer,
  onSent,
  onOpenCompose,
}: ChatQuickReplyProps) {
  const [text, setText] = useState("");
  const [replyToSender, setReplyToSender] = useState(false);
  // The choice belongs to one reply target; a new message starts over.
  useEffect(() => {
    setReplyToSender(false);
  }, [latestReceivedEmailId]);
  // A text that was sent and came back is still for what it was sent to, with
  // its key, whatever came in meanwhile. Any other text is for the newest.
  const [ownTarget, setOwnTarget] = useState<ChatTarget | null>(null);
  const ownTargetRef = useRef(ownTarget);
  function keepTarget(own: ChatTarget | null) {
    ownTargetRef.current = own;
    setOwnTarget(own);
  }
  const target: ChatTarget = ownTarget ?? {
    emailId: latestReceivedEmailId,
    to: personEmail,
    cc: replyCc ?? [],
    replyRecipients,
    customer: customer ?? null,
    subject: subject ?? null,
    toSender: replyToSender,
  };
  const isEarlier =
    !!target.emailId && target.emailId !== latestReceivedEmailId;
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [{ undoSendSeconds }] = useCommonSettings();
  // The text is kept in the tab under the conversation, not the message it
  // answers: new mail changes that one while the box stays open.
  const copyOwner = useCopyOwner();
  const boxSlot = `box:${inboxAddress}:${conversationKey}`;
  const keptKey = `${copyOwner?.userId ?? ""}:${boxSlot}`;
  // One key per message typed here: every attempt sends it, a sent message
  // forgets it.
  const sendContext = `send:${boxSlot}`;
  // The conversation on screen, null once the box is gone.
  const shownRef = useRef<string | null>(keptKey);
  useEffect(() => {
    shownRef.current = keptKey;
    return () => {
      shownRef.current = null;
    };
  }, [keptKey]);
  const textRef = useRef(text);
  textRef.current = text;
  // What came back and may have been sent: it has a draft slot of its own, with
  // its key, and still answers what it answered. All else is kept in the box's.
  const returnedRef = useRef<{ text: UnsentText; draft: DraftValues } | null>(
    null,
  );
  const followsReplyTo = target.replyRecipients.length > 0 && !target.toSender;
  /** While it is in the box, no list shows it. */
  const releaseRef = useRef<(() => void) | null>(null);
  function setReturned(returned: typeof returnedRef.current) {
    releaseRef.current?.();
    returnedRef.current = returned;
    releaseRef.current = returned && holdSlot(returned.text.slot);
  }
  /** The address a draft is saved with: it tells who a reply goes to. */
  const draftTo = (of: ChatTarget) =>
    of.replyRecipients.length > 0 && !of.toSender
      ? of.replyRecipients[0].email
      : (of.emailId && of.customer?.email) || of.to;
  // Always names the person: new mail of somebody else can move the target
  // while the user types, under the same subject. Person first, so that a long
  // subject does not cut them off. Without a received message the "To: …" line
  // names them.
  const goesTo = target.emailId ? draftTo(target) : "";
  const about = plainSubject(target.subject);
  const replyingTo =
    (isEarlier
      ? `Replying to an earlier message from ${target.customer?.email ?? target.to}`
      : `Replying to${goesTo && ` ${goesTo}`}`) + (about && `: ${about}`);
  function chooseSender(toSender: boolean) {
    if (!ownTarget) return setReplyToSender(toSender);
    const own = { ...ownTarget, toSender };
    keepTarget(own);
    const returned = returnedRef.current;
    if (returned) returned.draft = { ...returned.draft, to: draftTo(own) };
  }
  /** The message as a draft: a reply says which message it answers. */
  const asDraft = (bodyText: string): DraftValues => ({
    fromAddress: inboxAddress,
    to: draftTo(target),
    cc: target.cc,
    subject: replySubject(target.subject),
    bodyHtml: plainTextToHtml(bodyText),
    bodyText,
    ...(target.emailId ? { replyToEmailId: target.emailId } : {}),
  });
  const keepText = () => {
    const value = textRef.current;
    const returned = returnedRef.current;
    if (returned && value.trim())
      keepInTab(returned.text, withBody(returned.draft, value));
    else if (value.trim())
      keepCopy(
        copyOwner,
        boxSlot,
        { bodyText: value },
        undefined,
        ownTargetRef.current ?? undefined,
      );
    else dropText();
  };
  /** The box is empty: the next message is another one. */
  function dropText() {
    const key = returnedRef.current?.text.key;
    if (key) {
      dropSending(copyOwner, key);
      forgetSendKey(sendContext);
    }
    setReturned(null);
    keepTarget(null);
    dropCopy(copyOwner, boxSlot);
  }
  const keepTextRef = useRef(keepText);
  keepTextRef.current = keepText;
  const filesRef = useRef(files);
  filesRef.current = files;
  const show = (value: string, attached: File[]) => {
    textRef.current = value;
    filesRef.current = attached;
    setText(value);
    setFiles(attached);
  };

  useEffect(() => {
    const timer = setTimeout(() => keepTextRef.current(), KEEP_AFTER_MS);
    return () => clearTimeout(timer);
  }, [text, ownTarget]);

  // Opening the conversation: what was kept of it comes back.
  useEffect(() => {
    const kept = keptFor(keptKey);
    // Not during a sign-out: if that fails, it can still come back.
    if (kept) keptMessages.delete(keptKey);
    const copy = readCopy(copyOwner, boxSlot);
    const stored = copy?.values.bodyText;
    if (kept || stored) {
      show(stored ?? kept?.written ?? "", kept?.files ?? []);
      keepTarget((stored ? copy?.target : kept?.target) ?? null);
    }
    const keepNow = () => keepTextRef.current();
    window.addEventListener("pagehide", keepNow);
    const unregister = registerComposer({ keepNow });
    return () => {
      unregister();
      window.removeEventListener("pagehide", keepNow);
      const written = textRef.current;
      const returned = returnedRef.current;
      if (returned && written.trim()) {
        setReturned(null);
        void keepAsDraft(
          returned.text,
          withBody(returned.draft, written),
          filesRef.current,
        );
      } else {
        // This render's: another conversation may be on its way in.
        keepText();
        if (written || filesRef.current.length > 0)
          keptMessages.set(keptKey, {
            written,
            files: filesRef.current,
            target: ownTargetRef.current,
            owner: copyOwner,
          });
      }
      forgetSendKey(sendContext);
      setReturned(null);
      keepTarget(null);
      show("", []);
      setError(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keptKey]);

  /** Moves the message to the full editor. */
  function moveToCompose() {
    if (!onOpenCompose) return;
    const moved: MovedText = {
      values: text.trim() ? asDraft(text) : {},
      files,
      recipient: followsReplyTo ? "reply_to" : "sender",
      target,
      text: returnedRef.current?.text ?? null,
    };
    // Its key goes with it.
    setReturned(null);
    keepTarget(null);
    forgetSendKey(sendContext);
    dropCopy(copyOwner, boxSlot);
    show("", []);
    setError(null);
    onOpenCompose(moved);
  }

  const totalAttachmentBytes = files.reduce((s, f) => s + f.size, 0);
  const overCap = totalAttachmentBytes > ATTACHMENT_CAP_BYTES;

  // Auto-grow: set height to scrollHeight, clamped to ~6 lines (~ 132px).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    const max = 132;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [text]);

  // The box clears as soon as a message is sent, so a new one can be
  // written (and sent) while the last is still in its undo window.
  const hasRecipient = !!(target.emailId || target.to);
  const canSend = hasRecipient && text.trim().length > 0 && !overCap;

  const savedReplies = useSavedReplies({
    inbox: inboxAddress,
    customer: followsReplyTo
      ? target.replyRecipients[0]
      : (target.customer ?? { email: target.to }),
  });
  const { attach, close: closeSavedReplies } = savedReplies;
  useEffect(() => {
    if (!ref.current) return;
    attach(textareaBox(ref.current));
    return () => attach(null);
  }, [attach]);
  // Sending empties the box without a keystroke.
  useEffect(() => {
    if (!text) closeSavedReplies();
  }, [text, closeSavedReplies]);

  function handleSend() {
    if (!canSend) return;
    setError(null);
    const sentText = text;
    const sentFiles = files;
    const sentTo = target;
    const { emailId: replyId, cc } = target;
    const filesPayload =
      sentFiles.length > 0
        ? { files: sentFiles.map((file) => ({ file })) }
        : {};
    // Pressing Send freezes the message and claims its key; the pending
    // send owns the key until it goes out or is undone. From here on it is a
    // text of its own, which Drafts lists when a reload cuts the send off.
    const context = sendContext;
    const returned = returnedRef.current?.text;
    if (returned?.key) resumeSend(context, returned.key);
    else forgetSendKey(context);
    const idempotencyKey = beginSend(context);
    const message: UnsentText = {
      ...(returned ?? {
        owner: copyOwner,
        slot: ownSlot(),
        known: [],
      }),
      key: idempotencyKey,
    };
    const draft = asDraft(sentText);
    setReturned(null);
    keepTarget(null);
    keepInTab(message, draft, idempotencyKey);
    dropCopy(copyOwner, boxSlot);
    show("", []);
    const recipient = followsReplyTo ? "reply_to" : "sender";
    const send = async () => {
      if (replyId) {
        // Default to reply-all semantics for the chat bubble: carry the
        // original CC roster (already filtered by the parent to exclude
        // our own inbox) so group conversations don't silently collapse
        // to a 1:1. Users who want plain "reply" open the full composer.
        await replyToEmail(replyId, {
          bodyHtml: plainTextToHtml(sentText),
          bodyText: sentText,
          fromAddress: inboxAddress,
          ...(cc.length > 0 ? { cc } : {}),
          ...filesPayload,
          // Always the target this box showed: with no hint on screen the
          // reply goes to the sender, never to a Reply-To the user didn't see.
          recipient,
          idempotencyKey,
          author: copyOwner?.userId,
        });
      } else {
        await sendEmail({
          to: sentTo.to,
          ...(cc.length > 0 ? { cc } : {}),
          fromAddress: inboxAddress,
          subject: replySubject(sentTo.subject) || NO_SUBJECT,
          bodyHtml: plainTextToHtml(sentText),
          bodyText: sentText,
          ...filesPayload,
          idempotencyKey,
          author: copyOwner?.userId,
        });
      }
    };
    // The box can show another conversation by the time this one is over.
    const onScreen = () => shownRef.current === keptKey;
    // Undo, or a failed send: the message goes back in the box. It never
    // shares the box: it is a draft when the user has typed something new, or
    // closed the conversation. Returns whether it is in the box.
    const comeBack = (outcome: "undone" | { failed: unknown }): boolean => {
      const maybeSent = mayHaveGone(outcome, !!returned);
      if (!maybeSent) {
        dropSending(copyOwner, idempotencyKey);
        delete message.key;
      }
      if (!onScreen() || textRef.current.trim() || filesRef.current.length) {
        forgetSendKey(context);
        void keepAsDraft(message, draft, sentFiles);
        return false;
      }
      show(sentText, sentFiles);
      setReturned(maybeSent ? { text: message, draft } : null);
      keepTarget(sentTo);
      keepTextRef.current();
      return true;
    };

    sendWithUndo({
      seconds: undoSendSeconds,
      label: "Sending…",
      send,
      onUndo: () => {
        finishSend(context, idempotencyKey, "undone");
        if (comeBack("undone"))
          requestAnimationFrame(() => ref.current?.focus());
      },
      onSent: () => {
        finishSend(context, idempotencyKey, "sent");
        dropSending(copyOwner, idempotencyKey);
        dispatchEmailSent({
          fromAddress: inboxAddress,
          to: sentTo.to,
          origin: "chat-quick-reply",
        });
        if (onScreen()) onSent();
      },
      onError: (e) => {
        // The message goes back to the box with the same key, so sending it
        // again cannot send it twice.
        finishSend(context, idempotencyKey, "failed");
        const keyProblem = sendKeyProblem(e, context);
        console.error(e);
        if (!comeBack({ failed: e })) return;
        // Prefer what the server said — a Gmail reply it refused was *not*
        // queued and has to be sent again, which the generic string hides.
        setError(
          keyProblem ?? serverErrorMessage(e) ?? "Failed to send message",
        );
      },
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Enter inserts a newline (default). Cmd/Ctrl+Enter sends.
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSend();
    }
  }

  return (
    <div
      className="border-t border-border bg-card px-3 pt-3 sm:px-5"
      style={{ paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }}
    >
      {(goesTo || about) && (
        <p
          data-testid="chat-replying-to"
          className="mb-2 truncate text-xs text-text-tertiary"
          title={replyingTo}
        >
          {replyingTo}
        </p>
      )}
      {target.emailId && target.replyRecipients.length > 0 && (
        <ReplyToHint
          recipients={target.replyRecipients}
          toSender={target.toSender}
          onToggle={chooseSender}
          className="mb-2"
        />
      )}
      {!target.emailId && (
        <p
          data-testid="chat-recipients"
          className="mb-2 break-words text-xs text-text-tertiary"
        >
          {hasRecipient
            ? `To: ${target.to}`
            : "There is nobody to write to here. Open in full compose to choose a recipient."}
          {target.cc.length > 0 && (
            <> · Cc: {target.cc.map((c) => c.email).join(", ")}</>
          )}
        </p>
      )}
      <SendingPausedNotice className="mb-2" />
      {files.length > 0 && (
        <div className="mb-2">
          <AttachmentChips
            files={files}
            capBytes={ATTACHMENT_CAP_BYTES}
            onRemove={(idx) =>
              setFiles((prev) => prev.filter((_, i) => i !== idx))
            }
          />
        </div>
      )}
      <div className="flex items-end gap-1 rounded-xl border border-border-strong bg-card p-1.5 shadow-card transition-[border-color,box-shadow] focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/15">
        <textarea
          ref={ref}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            savedReplies.track(true);
          }}
          onSelect={() => savedReplies.track(false)}
          onBlur={savedReplies.close}
          onKeyDown={handleKeyDown}
          rows={1}
          aria-label="Message"
          placeholder={target.emailId ? "Type a reply…" : "Type a message…"}
          className="flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-tertiary disabled:text-text-tertiary"
        />
        {savedReplies.menu}
        <SavedRepliesButton
          replies={savedReplies}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
        />
        <AttachmentPicker
          onFilesAdded={(added) => setFiles((prev) => [...prev, ...added])}
        />
        {onOpenCompose && (
          <button
            type="button"
            onClick={moveToCompose}
            title="Open in full compose (change sender, add CC, attachments…)"
            aria-label="Open in full compose"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
          >
            <Maximize2 size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={handleSend}
          disabled={!canSend}
          className="inline-flex h-8 shrink-0 items-center rounded-lg bg-accent px-3.5 text-[13px] font-medium text-accent-foreground shadow-card transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          Send
        </button>
      </div>
      <div className="mt-1.5 flex items-center justify-between">
        {error ? (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        ) : (
          <span className="text-xs text-text-tertiary">
            Sending from <span className="font-medium">{inboxAddress}</span>
            {/* No keyboard on touch screens: skip the shortcut hint. */}
            <span className="[@media(hover:none)]:hidden">
              {" · "}⌘/Ctrl + Enter to send
            </span>
            {onOpenCompose && (
              <>
                {" · "}
                <button
                  type="button"
                  onClick={moveToCompose}
                  className="font-medium text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
                >
                  open in compose
                </button>
              </>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
