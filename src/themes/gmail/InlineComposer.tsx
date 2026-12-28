import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  Forward,
  Maximize2,
  Reply,
  ReplyAll,
  Send,
  Trash2,
} from "lucide-react";
import TiptapEditor from "@/components/TiptapEditor";
import { replyCustomer } from "@/components/saved-replies/customer";
import SavedRepliesButton from "@/components/saved-replies/SavedRepliesButton";
import { useSavedReplies } from "@/components/saved-replies/useSavedReplies";
import CcInput, { ccProblem, useCc } from "@/components/CcInput";
import { replyToEmail, sendEmail, type CcEntry, type Email } from "@/lib/api";
import { dispatchEmailSent } from "@/lib/email-events";
import { sanitizeEmailHtml } from "@/lib/sanitize-html";
import MailHtml from "@/components/MailHtml";
import { useDraftAutosave } from "@/lib/use-draft-autosave";
import { useCopyOwner } from "@/lib/use-copy-owner";
import { dropSending, hasSignedOut, sameCc } from "@/lib/draft-copy";
import { keepAsDraft, returnText, type UnsentText } from "@/lib/unsent-text";
import { sendWithUndo } from "@/lib/undo-send";
import { showToast } from "@/lib/toast";
import {
  beginSend,
  finishSend,
  forgetSendKey,
  sendKeyProblem,
} from "@/lib/send-key";
import { cn } from "@/lib/utils";
import type { ComposePrefill } from "@/pages/ComposeModal";
import { Avatar } from "./ui";

export type InlineMode = "reply" | "replyAll" | "forward";

/** What the box holds, for when it opens again after Undo or a failed send. */
export interface InlineContent {
  fromAddress: string;
  to: string;
  cc: CcEntry[];
  showCc: boolean;
  bodyHtml: string;
  bodyText: string;
  text?: UnsentText;
}

interface Identity {
  email: string;
  displayName: string | null;
  signatureHtml?: string | null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// A forward goes to each recipient with its own key derived from the
// message's; a retry skips the recipients its earlier attempts reached.
const forwarded = new Map<string, Set<string>>();

/**
 * Gmail's inline reply / forward box at the bottom of a conversation. It
 * shares its draft (`reply:<emailId>`) with the pop-out ReplyComposer, so
 * popping out keeps what was typed.
 */
export function InlineComposer({
  mode,
  target,
  party,
  inboxes,
  identities,
  internalDomains,
  subject,
  forwardHtml,
  meName,
  meEmail,
  onModeChange,
  onClose,
  onSent,
  onPopOut,
  onReopen,
  initial,
  undoSeconds,
}: {
  /**
   * Reopen this box with its content (after Undo, or if the send failed).
   * Answers false when its conversation is no longer on screen.
   */
  onReopen: (content: InlineContent) => boolean | void;
  /** Content to open with, in place of the saved draft. */
  initial?: InlineContent;
  /** Undo Send delay (account setting). */
  undoSeconds: number;
  mode: InlineMode;
  target: Email;
  /** Who a reply goes to. */
  party: { name: string | null; email: string };
  /** Inboxes this conversation lives in (reply From choices). */
  inboxes: string[];
  identities: Identity[];
  internalDomains: string[];
  subject: string;
  /** Forwarded message block (already sanitized). */
  forwardHtml: string;
  meName?: string | null;
  meEmail?: string;
  onModeChange: (m: InlineMode) => void;
  onClose: () => void;
  onSent: () => void;
  /** A forward goes on in the window it opens, with its draft (`text`). */
  onPopOut: (current: ComposePrefill) => void;
}) {
  const isForward = mode === "forward";
  const ours = useMemo(
    () => new Set(identities.map((i) => i.email.toLowerCase())),
    [identities],
  );
  const fromChoices = useMemo(() => {
    const list = inboxes.filter((i) => ours.has(i.toLowerCase()));
    return list.length ? list : identities.map((i) => i.email);
  }, [inboxes, identities, ours]);
  const defaultFrom =
    (target.type === "received" ? target.recipient : target.fromAddress) ??
    fromChoices[0] ??
    "";
  const [fromAddress, setFromAddress] = useState(
    initial?.fromAddress ?? defaultFrom,
  );
  const [to, setTo] = useState(initial?.to ?? (isForward ? "" : party.email));
  // Reply all copies the original Cc, minus our own inboxes.
  const replyAllCc = useMemo(
    () => (target.cc ?? []).filter((c) => !ours.has(c.email.toLowerCase())),
    [target.cc, ours],
  );
  const [cc, setCc, ccInput] = useCc(
    () => initial?.cc ?? (mode === "replyAll" ? replyAllCc : []),
  );
  // The Cc that this reply type opens with.
  const [openedCc, setOpenedCc] = useState(() =>
    mode === "replyAll" ? replyAllCc : [],
  );
  const [showCc, setShowCc] = useState(
    initial?.showCc ?? (mode === "replyAll" && cc.length > 0),
  );
  const [bodyHtml, setBodyHtml] = useState(
    initial?.bodyHtml ?? (isForward ? forwardHtml : ""),
  );
  const [bodyText, setBodyText] = useState(initial?.bodyText ?? "");
  // `initial` can go while the box stays open (the reply type changes).
  const [restore] = useState(!initial);
  const [error, setError] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  // Switching Reply all ↔ Reply adds or removes the reply-all Cc; anyone
  // the user added stays, and the Cc row shows whenever it has someone, so
  // Send never reaches a recipient the box doesn't show.
  const shownMode = useRef(mode);
  useEffect(() => {
    if (shownMode.current === mode) return;
    shownMode.current = mode;
    const replyAll = new Set(replyAllCc.map((c) => c.email.toLowerCase()));
    const added = cc.filter((c) => !replyAll.has(c.email.toLowerCase()));
    const next = mode === "replyAll" ? [...replyAllCc, ...added] : added;
    setCc(next);
    setOpenedCc(mode === "replyAll" ? replyAllCc : []);
    setShowCc(next.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  // Focus the editor when the box opens, and bring it into view.
  useEffect(() => {
    const el = wrapRef.current;
    const t = window.setTimeout(() => {
      if (!isForward)
        el?.querySelector<HTMLElement>("[contenteditable=true]")?.focus({
          preventScroll: true,
        });
      el?.scrollIntoView({ block: "end", behavior: "smooth" });
    }, 120);
    return () => window.clearTimeout(t);
  }, []);

  const savedReplies = useSavedReplies({
    inbox: fromAddress,
    inboxName: identities.find((i) => i.email === fromAddress)?.displayName,
    customer: isForward
      ? { email: to.split(/[,;\s]+/).find(Boolean) ?? "" }
      : replyCustomer(target, party),
  });

  const empty = !bodyHtml || bodyHtml === "<p></p>";
  const copyOwner = useCopyOwner();
  const contextKey = isForward ? `forward:${target.id}` : `reply:${target.id}`;
  const draftValues = isForward
    ? { fromAddress, to, cc, subject: `Fwd: ${subject}`, bodyHtml, bodyText }
    : {
        fromAddress,
        to: party.email,
        cc,
        bodyHtml,
        bodyText,
        replyToEmailId: target.id,
      };
  const ccChanged = !sameCc(cc, openedCc);
  const { discard, handOff, holdForSend } = useDraftAutosave({
    contextKey,
    enabled: true,
    isEmpty:
      !(ccChanged && cc.length > 0) &&
      (isForward ? !to.trim() && (bodyHtml === forwardHtml || empty) : empty),
    touched: () => ccChanged,
    restore,
    text: initial?.text,
    values: draftValues,
    onRestore: (d, notice) => {
      if (notice) setError(notice);
      if (d.bodyHtml) setBodyHtml(d.bodyHtml);
      if (d.bodyText) setBodyText(d.bodyText);
      if (d.cc) {
        setCc(d.cc);
        setShowCc(d.cc.length > 0);
      }
      if (d.fromAddress) setFromAddress(d.fromAddress);
      if (isForward && d.toAddress) setTo(d.toAddress);
    },
  });

  const signature = useMemo(() => {
    const id = identities.find((i) => i.email === fromAddress);
    return id?.signatureHtml ? sanitizeEmailHtml(id.signatureHtml) : null;
  }, [identities, fromAddress]);

  const sendContext = `send:${contextKey}`;
  useEffect(() => () => forgetSendKey(sendContext), [sendContext]);

  // Send closes the box at once and hands off to sendWithUndo, so there's
  // no in-flight state to guard here.
  const send = () => {
    setError("");
    const finalBody = signature
      ? `${bodyHtml}<div data-signature>${signature}</div>`
      : bodyHtml;
    const recipients = to
      .split(/[,;\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    if (isForward) {
      if (!recipients.length || !recipients.every((r) => EMAIL_RE.test(r))) {
        setError("Add a valid recipient");
        return;
      }
    } else if (empty) {
      setError("Write a reply first");
      return;
    }
    const wrongCc = showCc && ccProblem(cc);
    if (wrongCc) return setError(wrongCc);
    // What the box opens with again on Undo or on failure.
    const content = { fromAddress, to, cc, showCc, bodyHtml, bodyText };
    const payloadCc = showCc && cc.length ? cc : undefined;
    const text = bodyText.trim() ? { bodyText } : {};
    const idempotencyKey = beginSend(sendContext);
    /** A forward is one request per recipient. */
    const keyFor = (r: string) => `${idempotencyKey}:${encodeURIComponent(r)}`;
    // The draft is kept until the real send succeeds. This save replaces the
    // close-flush, and the draft goes once sent unless a newer one took the
    // slot.
    const hold = holdForSend(idempotencyKey, {
      save: true,
      ...(isForward ? { lastKey: keyFor(recipients.at(-1)!) } : {}),
    });
    const comeBack = (outcome: "undone" | { failed: unknown }) => {
      hold.release();
      const text = returnText(
        copyOwner,
        idempotencyKey,
        contextKey,
        draftValues,
        outcome,
      );
      if (onReopen({ ...content, text }) !== false) return;
      forgetSendKey(sendContext);
      void keepAsDraft(text, draftValues);
    };
    onClose();
    sendWithUndo({
      seconds: undoSeconds,
      label: isForward ? "Forwarding…" : "Sending…",
      send: async () => {
        const draft = await hold.draft();
        if (isForward) {
          const reached = forwarded.get(idempotencyKey) ?? new Set<string>();
          forwarded.set(idempotencyKey, reached);
          for (const r of recipients) {
            if (reached.has(r)) continue;
            if (hasSignedOut(copyOwner))
              throw new Error("You signed out before it was sent to everyone.");
            await sendEmail({
              idempotencyKey: keyFor(r),
              author: copyOwner?.userId,
              // It is a draft until everyone was sent to.
              ...(r === recipients.at(-1) ? { draft } : {}),
              to: r,
              fromAddress,
              cc: payloadCc,
              subject: `Fwd: ${subject}`,
              bodyHtml: finalBody,
              ...text,
            });
            reached.add(r);
          }
        } else {
          await replyToEmail(target.id, {
            bodyHtml: finalBody,
            ...text,
            fromAddress,
            ...(payloadCc ? { cc: payloadCc } : {}),
            recipient: "sender",
            idempotencyKey,
            draft,
            author: copyOwner?.userId,
          });
        }
      },
      onUndo: () => {
        finishSend(sendContext, idempotencyKey, "undone");
        forwarded.delete(idempotencyKey);
        comeBack("undone");
      },
      onSent: () => {
        finishSend(sendContext, idempotencyKey, "sent");
        dropSending(copyOwner, idempotencyKey);
        forwarded.delete(idempotencyKey);
        void hold.deleteIfUnchanged();
        dispatchEmailSent({
          fromAddress,
          to: isForward ? recipients[0] : party.email,
          origin: isForward ? "compose" : "reply",
        });
        onSent();
      },
      onError: (e) => {
        finishSend(sendContext, idempotencyKey, "failed");
        // The box reopens without an error line, so a key problem (an
        // earlier attempt may have gone out) is told in a toast.
        const problem = sendKeyProblem(e, sendContext);
        if (problem)
          showToast({
            kind: "error",
            message: "Message not sent",
            description: problem,
          });
        comeBack({ failed: e });
      },
    });
  };

  const ModeIcon =
    mode === "forward" ? Forward : mode === "replyAll" ? ReplyAll : Reply;

  return (
    <div
      ref={wrapRef}
      className="flex scroll-mb-6 gap-3"
      data-testid="gmail-inline-composer"
      data-inline-reply
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          send();
        }
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <Avatar name={meName} email={meEmail} size={40} className="mt-1" />
      <div className="min-w-0 flex-1 rounded-[8px] shadow-raised">
        <div className="flex items-center gap-1 border-b border-border px-2 py-1 text-sm">
          <label className="relative flex items-center">
            <span className="sr-only">Reply type</span>
            <ModeIcon
              size={18}
              className="pointer-events-none absolute left-2 text-text-secondary"
            />
            <select
              value={mode}
              onChange={(e) => onModeChange(e.target.value as InlineMode)}
              className="h-8 appearance-none rounded-[4px] bg-transparent pl-8 pr-6 text-sm hover:bg-bg-muted"
              aria-label="Reply type"
              data-testid="gmail-inline-mode"
            >
              <option value="reply">Reply</option>
              <option value="replyAll">Reply all</option>
              <option value="forward">Forward</option>
            </select>
            <ChevronDown
              size={14}
              className="pointer-events-none absolute right-1.5 text-text-secondary"
            />
          </label>
          {isForward ? (
            <input
              value={to}
              onChange={(e) => setTo(e.target.value)}
              placeholder="To"
              aria-label="To"
              className="h-8 min-w-0 flex-1 bg-transparent px-2 outline-none"
              data-testid="gmail-inline-to"
              autoFocus
            />
          ) : (
            <span className="min-w-0 flex-1 truncate px-2">
              {party.name ? `${party.name} <${party.email}>` : party.email}
            </span>
          )}
          {!showCc && (
            <button
              type="button"
              className="rounded px-2 text-xs text-text-secondary hover:underline"
              onClick={() => setShowCc(true)}
            >
              Cc
            </button>
          )}
          <button
            type="button"
            className="gm-icon-btn gm-sm"
            aria-label="Pop out reply"
            title="Pop out reply"
            onClick={() =>
              onPopOut({
                from: fromAddress || undefined,
                to: to || undefined,
                cc,
                bodyHtml,
                bodyText,
                text: isForward ? handOff() : undefined,
              })
            }
            data-testid="gmail-inline-popout"
          >
            <Maximize2 size={16} />
          </button>
        </div>
        {showCc && (
          <div className="flex items-center gap-2 border-b border-border px-3 py-1 text-sm">
            <span className="text-text-secondary">Cc</span>
            <div className="min-w-0 flex-1">
              <CcInput
                {...ccInput}
                internalDomains={internalDomains}
                placeholder="Add people"
              />
            </div>
          </div>
        )}
        {fromChoices.length > 1 && (
          <div className="flex items-center gap-2 border-b border-border px-3 py-1 text-sm">
            <span className="text-text-secondary">From</span>
            <select
              value={fromAddress}
              onChange={(e) => setFromAddress(e.target.value)}
              className="h-8 min-w-0 flex-1 bg-transparent outline-none"
              aria-label="From"
            >
              {fromChoices.map((f) => {
                const id = identities.find((i) => i.email === f);
                return (
                  <option key={f} value={f}>
                    {id?.displayName ? `${id.displayName} <${f}>` : f}
                  </option>
                );
              })}
            </select>
          </div>
        )}
        <div className="gm-inline-editor px-1">
          <TiptapEditor
            content={bodyHtml}
            onUpdate={(html, text) => {
              setBodyHtml(html);
              setBodyText(text);
            }}
            placeholder={isForward ? "" : "Write your reply…"}
            savedReplies={savedReplies}
          />
        </div>
        {signature && (
          <MailHtml
            look="gmail"
            className="gm-msg-body px-4 pb-2 text-sm text-text-secondary"
            html={`-- <br/>${signature}`}
          />
        )}
        {error && (
          <p className="px-4 pb-2 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <div className="flex items-center gap-2 px-3 pb-3 pt-1">
          <button
            type="button"
            onClick={send}
            className={cn(
              "inline-flex h-9 items-center gap-2 rounded-full bg-accent px-5 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-60",
            )}
            title="Send (Ctrl+Enter)"
            data-testid="gmail-inline-send"
          >
            Send
            <Send size={16} />
          </button>
          <SavedRepliesButton
            replies={savedReplies}
            className="gm-icon-btn gm-sm"
            iconSize={18}
            align="start"
          />
          <div className="flex-1" />
          <button
            type="button"
            className="gm-icon-btn gm-sm"
            aria-label="Discard draft"
            title="Discard draft"
            onClick={() => discard({ close: onClose, problem: setError })}
          >
            <Trash2 size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}
