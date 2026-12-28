import { useState, useMemo, useRef, useEffect, useLayoutEffect } from "react";
import {
  Inbox,
  Link2,
  Maximize2,
  Paperclip,
  Trash2,
  UserPen,
  ArrowDown,
  Check,
} from "lucide-react";
import type { Email } from "@/lib/api";
import type { ThreadInboxGroup } from "@/components/ThreadInboxSection";
import ChatQuickReply, { type MovedText } from "@/components/ChatQuickReply";
import {
  replyCustomer,
  type Customer,
} from "@/components/saved-replies/customer";
import ImageAttachments, {
  splitAttachments,
} from "@/components/ImageAttachments";
import CcChips, { RosterDiffNotice } from "@/components/CcChips";
import { plainSubject, replySubject } from "@/lib/subject";
import { rosterOf, diffRosters } from "@/lib/roster";
import type { ComposePrefill } from "@/pages/ComposeModal";
import MailHtml from "@/components/MailHtml";
import { copyMessageLink, messageDomId } from "@/lib/message-link";
import {
  stripSignatureFromHtml,
  stripSignatureFromText,
} from "@/lib/signatures";
import { useCommonSettings } from "@/lib/default-layout-settings";
import { MAYBE_SENT } from "@/lib/draft-copy";
import { handOver } from "@/lib/unsent-text";
import UnsentReplies from "@/components/UnsentReplies";
import { useCopyOwner } from "@/lib/use-copy-owner";

interface ChatInboxSectionProps {
  group: ThreadInboxGroup;
  personEmail: string;
  /** Who writes in a one-to-one timeline: each address with its name. */
  people?: Customer[];
  /** Domains we treat as "internal" for CC chip coloring. */
  internalDomains?: string[];
  /**
   * Per-bubble sender override — used in group conversations to label
   * each received bubble with the actual sender's name. Returns null
   * to fall back to the default behavior.
   */
  senderResolver?: (
    email: Email,
  ) => { email: string; name: string | null } | null;
  onOpenHtml: (email: Email) => void;
  onMarkRead: (email: Email) => void;
  onDelete: (emailId: string) => void;
  onReassign?: (email: Email) => void;
  onSent: () => void;
  /**
   * What names this conversation however its messages change (the person's
   * address, the group's id): text typed in the reply box is kept under it.
   */
  conversationKey?: string;
  /**
   * Optional handoff to the global compose drawer. When provided, the
   * sticky reply renders an "open in compose" button that fires this
   * callback with a prefilled context (from + to + cc + subject) so the
   * user can keep typing in the full editor — change sender identity,
   * add a teammate to CC, attach files, etc.
   */
  onOpenCompose?: (prefill?: ComposePrefill, contextKey?: string) => void;
  /** Shown above the oldest message (the button for older ones). */
  older?: React.ReactNode;
}

const BUBBLE_TRUNCATE_CHARS = 480;

function emailToText(email: Email): string {
  if (email.bodyText) return email.bodyText;
  if (email.bodyHtml) {
    return (
      new DOMParser().parseFromString(email.bodyHtml, "text/html").body
        .textContent ?? ""
    );
  }
  return "";
}

/**
 * Heuristic: should we render an inline HTML preview card instead of dumping
 * the (often broken) plain-text fallback? True for marketing/transactional
 * emails that ship HTML-only or whose HTML is significantly richer than the
 * stripped-text fallback would be readable as.
 */
function shouldShowHtmlPreview(email: Email): boolean {
  const txt = email.bodyText?.trim() ?? "";
  const html = email.bodyHtml ?? "";
  if (!html) return false;
  if (!txt) return true;
  // Plain text exists but the HTML is significantly richer — render preview.
  const looksMarketingy = /<table|<style|class="/i.test(html);
  return looksMarketingy && html.length > 4000;
}

function dayLabel(ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  // On the calendar: a day with a clock change has 23 or 25 hours.
  const daysAgo = (n: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - n).getTime();
  const dDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (dDay === daysAgo(0)) return "Today";
  if (dDay === daysAgo(1)) return "Yesterday";
  if (dDay >= daysAgo(5)) {
    return d.toLocaleDateString([], { weekday: "long" });
  }
  return d.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

/** "Dec 21, 6:18 AM", with the year when it is not this one. */
function fullStamp(ts: Date): string {
  return ts.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    year: ts.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

interface BubbleProps {
  email: Email;
  /** Names for the addresses of a one-to-one timeline. */
  people?: Customer[];
  /** Shown above the message: what it is about, when that changes. */
  subject?: string;
  /**
   * The person this one-to-one timeline belongs to. A sent bubble addressed
   * to someone else (a reply that followed Reply-To) says who it went to.
   */
  personEmail?: string;
  internalDomains?: string[];
  senderResolver?: (
    email: Email,
  ) => { email: string; name: string | null } | null;
  onOpenHtml: (email: Email) => void;
  onMarkRead: (email: Email) => void;
  onDelete: (emailId: string) => void;
  onReassign?: (email: Email) => void;
}

function Bubble({
  email,
  people = [],
  subject,
  personEmail,
  internalDomains = [],
  senderResolver,
  onOpenHtml,
  onMarkRead,
  onDelete,
  onReassign,
}: BubbleProps) {
  // Resolve the sender label for received bubbles. In a group conversation,
  // each received bubble is from a different person; senderResolver lets
  // the parent supply per-message identity. Falls back to nothing for 1-on-1.
  const senderOverride = senderResolver?.(email) ?? null;
  const [expanded, setExpanded] = useState(false);
  const isSent = email.type === "sent";
  const isUnread = email.type === "received" && email.isRead === 0;
  const sentElsewhere =
    isSent &&
    !!personEmail &&
    !!email.toAddress &&
    email.toAddress.toLowerCase() !== personEmail.toLowerCase();

  // "Hide signatures in chat" (Settings, saved to the account). When on,
  // we strip the trailing signature block from each bubble's body so the
  // chat feed stays scannable.
  const [{ hideSignatures }] = useCommonSettings();

  // Apply the strip to a per-bubble copy of the email so downstream useMemos
  // operate on the pruned text/html rather than the raw originals.
  const visibleEmail = useMemo<Email>(() => {
    if (!hideSignatures) return email;
    return {
      ...email,
      bodyText: email.bodyText ? stripSignatureFromText(email.bodyText) : null,
      bodyHtml: email.bodyHtml ? stripSignatureFromHtml(email.bodyHtml) : null,
    };
  }, [email, hideSignatures]);

  const text = useMemo(() => emailToText(visibleEmail), [visibleEmail]);
  const showHtmlPreview = useMemo(
    () => shouldShowHtmlPreview(visibleEmail),
    [visibleEmail],
  );
  const truncated = text.length > BUBBLE_TRUNCATE_CHARS && !expanded;
  const displayText = truncated
    ? text.slice(0, BUBBLE_TRUNCATE_CHARS).trimEnd() + "…"
    : text;

  const ts = new Date(email.timestamp * 1000);
  const stamp = ts.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });

  // Image attachments preview as thumbnails; the rest stay download chips.
  const { images, files: downloadable } = splitAttachments(email.attachments);

  function handleClick() {
    if (isUnread) onMarkRead(email);
  }

  // Sender label: only shown on received bubbles in group conversations
  // (i.e. when senderOverride is supplied). Keeps 1-on-1 chats clean.
  const senderLabel =
    !isSent && senderOverride
      ? senderOverride.name && senderOverride.name.trim()
        ? senderOverride.name
        : senderOverride.email
      : null;

  const from = email.fromAddress?.toLowerCase();
  const author = isSent
    ? "You"
    : senderLabel ||
      people.find((p) => p.email.toLowerCase() === from)?.name?.trim() ||
      email.fromAddress ||
      personEmail ||
      "Unknown sender";

  return (
    <article
      id={messageDomId(email.id)}
      aria-label={`${author}, ${fullStamp(ts)}`}
      data-testid="chat-bubble"
      data-email-id={email.id}
      className={`group flex flex-col px-4 py-1.5 sm:px-6 scroll-mt-20 ${
        isSent ? "items-end" : "items-start"
      }`}
      onClick={handleClick}
      title={email.subject ?? undefined}
    >
      {subject && (
        <span
          data-testid="chat-subject"
          className="mb-1 max-w-[85%] truncate px-1 text-xs text-text-tertiary sm:max-w-[78%]"
          title={subject}
        >
          {subject}
        </span>
      )}
      {senderLabel && (
        <span
          className="mb-1 max-w-[85%] truncate px-1 text-xs font-medium text-text-secondary sm:max-w-[78%]"
          title={senderOverride?.email}
        >
          {senderLabel}
        </span>
      )}
      {showHtmlPreview ? (
        <div
          data-testid="chat-html-preview"
          className={`email-surface relative w-full max-w-[85%] overflow-hidden rounded-2xl text-left shadow-card ring-1 ring-border sm:max-w-[78%] ${
            isUnread ? "outline outline-2 outline-accent/50" : ""
          }`}
        >
          {/* Sanitized inline preview. Images render at their natural
              size, constrained only by the bubble width so aspect ratio
              is preserved — capping height made hero/inline images
              unreadably small. */}
          <MailHtml
            look="chat"
            className="max-w-none px-4 py-3 text-[13px] leading-relaxed"
            html={visibleEmail.bodyHtml ?? ""}
          />
        </div>
      ) : (
        <div
          className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed shadow-card sm:max-w-[78%] ${
            isSent
              ? "rounded-br-md bg-accent text-accent-foreground"
              : "rounded-bl-md border border-border bg-card text-text-primary"
          } ${isUnread ? "outline outline-2 outline-offset-1 outline-accent/50" : ""}`}
        >
          {displayText ? (
            <p className="whitespace-pre-wrap break-words">{displayText}</p>
          ) : (
            <p className="italic opacity-60">(no text content)</p>
          )}
          {text.length > BUBBLE_TRUNCATE_CHARS && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded(!expanded);
              }}
              className={`mt-1.5 text-xs font-medium underline-offset-2 hover:underline ${
                isSent ? "text-accent-foreground/85" : "text-text-secondary"
              }`}
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      )}

      {/* CC chips — sit just below the bubble */}
      {email.cc && email.cc.length > 0 && (
        <div
          className={`mt-1 flex max-w-[85%] sm:max-w-[78%] ${
            isSent ? "justify-end" : "justify-start"
          }`}
        >
          <CcChips
            cc={email.cc}
            internalDomains={internalDomains}
            variant="compact"
          />
        </div>
      )}

      <ImageAttachments
        images={images}
        size="sm"
        className={`mt-1.5 max-w-[85%] sm:max-w-[78%] ${
          isSent ? "justify-end" : "justify-start"
        }`}
      />

      {downloadable.length > 0 && (
        <div
          className={`mt-1.5 flex max-w-[85%] flex-wrap gap-1.5 sm:max-w-[78%] ${
            isSent ? "justify-end" : "justify-start"
          }`}
        >
          {downloadable.map((att) => (
            <a
              key={att.id}
              href={`/api/attachments/${att.id}`}
              onClick={(e) => e.stopPropagation()}
              title={att.filename}
              className="pt-chip h-6 min-w-0 max-w-full hover:bg-bg-muted"
            >
              <Paperclip size={12} className="shrink-0" />
              <span className="truncate leading-normal">{att.filename}</span>
            </a>
          ))}
        </div>
      )}

      <div
        className={`tabular mt-1 flex items-center gap-2 px-1 text-xs text-text-tertiary ${isSent ? "flex-row-reverse" : ""}`}
      >
        <span>{stamp}</span>
        {isSent && <Check size={11} className="text-text-tertiary" />}
        {sentElsewhere && (
          <span data-testid="chat-bubble-to">to {email.toAddress}</span>
        )}
        {email.bodyHtml && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenHtml(email);
            }}
            className="flex items-center gap-1 hover:text-text-primary"
            title="View original"
          >
            <Maximize2 size={12} />
            View original
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void copyMessageLink(email.id);
          }}
          data-testid="message-copy-link"
          className="flex items-center gap-1 rounded p-0.5 transition-opacity hover:text-text-primary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100"
          title="Copy link to this message"
        >
          <Link2 size={13} />
        </button>
        {onReassign && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onReassign(email);
            }}
            data-testid="message-reassign"
            className="flex items-center gap-1 rounded p-0.5 transition-opacity hover:text-text-primary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100"
            title="Reassign to another person"
          >
            <UserPen size={13} />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDelete(email.id);
          }}
          className="flex items-center gap-1 rounded p-0.5 transition-opacity hover:text-destructive [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100"
          title="Delete email"
        >
          <Trash2 size={13} />
        </button>
        {isUnread && !isSent && (
          <span
            className="h-2 w-2 rounded-full bg-accent"
            aria-label="Unread"
          />
        )}
      </div>
    </article>
  );
}

interface DaySeparatorProps {
  label: string;
}
function DaySeparator({ label }: DaySeparatorProps) {
  return (
    <div className="flex items-center gap-2 px-6 py-3">
      <span className="h-px flex-1 bg-border" />
      <span className="font-label rounded-full border border-border bg-card px-2.5 py-0.5 text-[10.5px] text-text-tertiary">
        {label}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

export default function ChatInboxSection({
  group,
  personEmail: _personEmail,
  people,
  internalDomains = [],
  senderResolver,
  onOpenHtml,
  onMarkRead,
  onDelete,
  onReassign,
  onSent,
  conversationKey,
  onOpenCompose,
  older,
}: ChatInboxSectionProps) {
  // Chronological order — oldest at top, newest at bottom.
  const chronological = useMemo(
    () => [...group.emails].reverse(),
    [group.emails],
  );

  // Group items by day for separators, and emit roster-diff notices
  // between consecutive messages where the *full* participant set
  // changes — not just CC. Diffing CC alone produces false positives
  // because the sender of a given message naturally isn't in their
  // own CC, so every speaker rotation looked like "X removed · Y added".
  const items = useMemo(() => {
    const out: Array<
      | { kind: "day"; key: string; label: string }
      | {
          kind: "roster";
          key: string;
          prev: Email["cc"];
          next: Email["cc"];
        }
      | { kind: "msg"; email: Email; subject?: string }
    > = [];
    let lastDay = "";
    let lastEmail: Email | null = null;
    let lastSubject = "";
    let lastRoster: Email["cc"] = [];
    for (const email of chronological) {
      const label = dayLabel(email.timestamp);
      if (label !== lastDay) {
        out.push({ kind: "day", key: `day-${label}-${email.id}`, label });
        lastDay = label;
      }
      const nextRoster = rosterOf(email, senderResolver);
      if (lastEmail) {
        const { joined, left } = diffRosters(lastRoster, nextRoster);
        if (joined.length || left.length) {
          out.push({
            kind: "roster",
            key: `roster-${lastEmail.id}-${email.id}`,
            prev: lastRoster,
            next: nextRoster,
          });
        }
      }
      const subject = plainSubject(email.subject);
      out.push({
        kind: "msg",
        email,
        subject: subject === lastSubject ? undefined : subject,
      });
      lastSubject = subject;
      lastEmail = email;
      lastRoster = nextRoster;
    }
    return out;
  }, [chronological, senderResolver]);

  const replyTarget = useMemo(
    () => group.emails.find((e) => e.type === "received") ?? null,
    [group.emails],
  );

  // CC carried into the inline reply so chat-bubble sends default to
  // "reply-all" — matches the full ReplyComposer's behavior. Strip our
  // own inbox so we don't CC ourselves.
  const replyCc = useMemo(() => {
    const ownInbox = group.inbox.toLowerCase();
    return (replyTarget?.cc ?? []).filter(
      (c) => c.email.toLowerCase() !== ownInbox,
    );
  }, [replyTarget, group.inbox]);

  // Nothing received yet: the next message goes on from the last one that went
  // out, with its people and its subject. The server says who they are.
  const lastSent = useMemo(
    () => group.emails.find((e) => e.followUpRecipients),
    [group.emails],
  );
  const [followUpTo, ...followUpCc] = lastSent?.followUpRecipients ?? [];
  const nextTo = replyTarget ? _personEmail : (followUpTo?.email ?? "");
  const nextCc = replyTarget ? replyCc : followUpCc;
  const nextSubject = (replyTarget ?? lastSent ?? group.emails[0])?.subject;

  // The message in the box moves to the full compose drawer, and is a reply
  // still when it was one: same draft, same target (which is an older message
  // than the last one when the text came back from a send).
  const copyOwner = useCopyOwner();
  const handleOpenInCompose = onOpenCompose
    ? (moved: MovedText) => {
        const { values, files, recipient, target } = moved;
        const { emailId } = target;
        const to = !emailId
          ? target.to
          : recipient === "reply_to"
            ? target.replyRecipients.map((r) => r.email).join(", ")
            : (target.customer?.email ?? target.to);
        const subject = replySubject(target.subject);
        const slot = emailId ? `reply:${emailId}` : "compose";
        const text = values.bodyText
          ? handOver(moved.text ?? { owner: copyOwner, slot, known: [] }, {
              ...values,
              subject,
            })
          : undefined;
        onOpenCompose(
          {
            from: group.inbox,
            to,
            cc: target.cc,
            subject,
            bodyHtml: values.bodyHtml ?? "",
            bodyText: values.bodyText ?? "",
            files,
            text,
            ...(text?.key ? { error: MAYBE_SENT } : {}),
            ...(emailId ? { replyTo: { emailId, recipient } } : {}),
          },
          text?.slot ?? slot,
        );
      }
    : undefined;

  // Scroll state for the messages pane
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const previousMsgIdsRef = useRef<Set<string>>(new Set());

  function scrollToBottom(behavior: ScrollBehavior = "smooth") {
    bottomRef.current?.scrollIntoView({ block: "end", behavior });
    setHasNewBelow(false);
    setIsAtBottom(true);
  }

  useLayoutEffect(() => {
    // Initial mount: jump to latest without animation
    scrollToBottom("auto");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ids = new Set(chronological.map((e) => e.id));
    // Only at the end: older messages come in at the start.
    const newest = chronological.at(-1)?.id;
    const hasNew = !!newest && !previousMsgIdsRef.current.has(newest);
    previousMsgIdsRef.current = ids;
    if (!hasNew) return;
    if (isAtBottom) {
      // User is already at bottom: keep them pinned to latest.
      requestAnimationFrame(() => scrollToBottom("smooth"));
    } else {
      // User scrolled up: surface a "new message" indicator instead.
      setHasNewBelow(true);
    }
  }, [chronological, isAtBottom]);

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom < 24;
    setIsAtBottom(atBottom);
    if (atBottom) setHasNewBelow(false);
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-subtle">
      {/* Inbox header — sticky at top of section. Slim, just the address. */}
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-card px-4 sm:px-5">
        <Inbox size={13} className="text-text-secondary" />
        <span className="text-xs font-medium text-text-secondary">
          {group.inbox}
        </span>
      </div>

      {/* Scrollable messages area */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* Top fade — hints at scrollable content above */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-8 bg-gradient-to-b from-bg-subtle to-transparent"
          aria-hidden
        />

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="smooth-scroll flex-1 overflow-y-auto py-2"
        >
          {older}
          {items.map((item) =>
            item.kind === "day" ? (
              <DaySeparator key={item.key} label={item.label} />
            ) : item.kind === "roster" ? (
              <RosterDiffNotice
                key={item.key}
                prev={item.prev ?? []}
                next={item.next ?? []}
                internalDomains={internalDomains}
              />
            ) : (
              <Bubble
                key={item.email.id}
                email={item.email}
                people={people}
                subject={item.subject}
                // Group threads name each sender already; only a one-to-one
                // timeline has a single person to compare against.
                personEmail={senderResolver ? undefined : _personEmail}
                internalDomains={internalDomains}
                senderResolver={senderResolver}
                onOpenHtml={onOpenHtml}
                onMarkRead={onMarkRead}
                onDelete={onDelete}
                onReassign={onReassign}
              />
            ),
          )}
          <div ref={bottomRef} className="h-2" />
        </div>

        {/* Bottom fade — hints at scrollable content below */}
        {!isAtBottom && (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-12 bg-gradient-to-t from-bg-subtle to-transparent"
            aria-hidden
          />
        )}

        {/* Floating "Jump to latest" pill */}
        {!isAtBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom("smooth")}
            className={`absolute bottom-3 left-1/2 z-20 flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium shadow-overlay transition-colors ${
              hasNewBelow
                ? "bg-accent text-accent-foreground"
                : "border border-border-strong bg-card text-text-primary"
            }`}
          >
            <ArrowDown size={12} />
            {hasNewBelow ? "New messages" : "Jump to latest"}
          </button>
        )}
      </div>

      {/* Sticky reply at the bottom of the section */}
      <div className="shrink-0">
        {onOpenCompose && (
          <UnsentReplies
            emails={group.emails}
            onOpen={(slot) => onOpenCompose(undefined, slot)}
          />
        )}
        <ChatQuickReply
          inboxAddress={group.inbox}
          latestReceivedEmailId={replyTarget?.id ?? null}
          personEmail={nextTo}
          subject={nextSubject}
          conversationKey={conversationKey}
          replyCc={nextCc}
          replyRecipients={replyTarget?.replyRecipients}
          customer={
            replyTarget &&
            (senderResolver?.(replyTarget) ??
              replyCustomer(replyTarget, { email: _personEmail }))
          }
          onSent={onSent}
          onOpenCompose={handleOpenInCompose}
        />
      </div>
    </div>
  );
}
