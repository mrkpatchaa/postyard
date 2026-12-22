import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Paperclip,
  Split,
} from "lucide-react";
import DeliveryProblemBadge from "@/components/DeliveryProblemBadge";
import ImageAttachments, {
  splitAttachments,
} from "@/components/ImageAttachments";
import InjectionChip from "@/components/InjectionChip";
import DeliveryBadge from "@/components/mail/DeliveryBadge";
import {
  fetchEmail,
  messageEmlUrl,
  type Attachment,
  type MailMessage,
} from "@/lib/api";
import { sanitizeEmailHtml } from "@/lib/sanitize-html";
import { dateTime } from "./case-text";
import type { TimelineLine } from "./case-timeline";
import CaseHistoryLine from "./CaseHistoryLine";

function addressLabel(
  address: { email: string; name?: string | null } | null,
): string {
  if (!address) return "Unknown";
  return address.name || address.email;
}

/** The message's files, read when its card is first opened. */
function Attachments({ message }: { message: MailMessage }) {
  const [files, setFiles] = useState<Attachment[] | null>(null);
  useEffect(() => {
    let alive = true;
    fetchEmail(message.ref.slice(message.ref.indexOf(":") + 1))
      .then((email) => {
        if (alive) setFiles(email.attachments ?? []);
      })
      .catch(() => {
        // The count below still says they exist.
      });
    return () => {
      alive = false;
    };
  }, [message.ref]);

  if (!files) {
    return (
      <p className="mt-3 inline-flex items-center gap-1 text-xs text-text-tertiary">
        <Paperclip className="h-3 w-3" />
        {message.attachmentCount} attachment
        {message.attachmentCount === 1 ? "" : "s"}
      </p>
    );
  }
  const { images, files: downloads } = splitAttachments(files);
  return (
    <>
      <ImageAttachments images={images} className="mt-3" />
      {downloads.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {downloads.map((file) => (
            <a
              key={file.id}
              href={`/api/attachments/${file.id}`}
              className="pt-chip h-6 hover:bg-bg-muted"
            >
              <Paperclip size={12} />
              {file.filename}
            </a>
          ))}
        </div>
      )}
    </>
  );
}

interface CaseMessageCardProps {
  message: MailMessage;
  /** The history lines this message caused. */
  lines: TimelineLine[];
  open: boolean;
  onToggle: () => void;
  /** Set when this message may be moved to a case of its own. */
  onSeparate?: () => void;
  busy: boolean;
  onOpenCase: (id: string) => void;
}

/** One message of a case: who, when, the text, its files and its lines. */
export default function CaseMessageCard({
  message,
  lines,
  open,
  onToggle,
  onSeparate,
  busy,
  onOpenCase,
}: CaseMessageCardProps) {
  const received = message.direction === "inbound";
  const recipients = [message.to, ...(message.additionalTo ?? [])]
    .map(addressLabel)
    .join(", ");
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div>
      <article
        data-testid="case-message"
        data-ref={message.ref}
        data-direction={message.direction}
        className={`rounded-[8px] border border-border ${
          received ? "bg-card" : "bg-bg-subtle"
        }`}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex w-full items-baseline gap-2 px-4 py-3 text-left"
        >
          <Chevron className="h-3.5 w-3.5 shrink-0 self-center text-text-tertiary" />
          <span className="min-w-0 flex-1 truncate text-sm">
            <span className="font-medium text-text-primary">
              {received ? addressLabel(message.from) : "You"}
            </span>
            {!received && (
              <span className="text-text-tertiary"> to {recipients}</span>
            )}
            {!open && message.bodyText && (
              <span className="text-text-tertiary">
                {" "}
                · {message.bodyText.trim().slice(0, 140)}
              </span>
            )}
          </span>
          <time className="shrink-0 text-xs tabular-nums text-text-tertiary">
            {dateTime(message.occurredAt)}
          </time>
        </button>

        {open && (
          <div className="border-t border-border px-4 pb-4 pt-3">
            <div className="flex flex-wrap items-center gap-1">
              {received && (
                <span className="text-xs text-text-tertiary">
                  {message.from?.email} to {recipients}
                </span>
              )}
              {message.cc.length > 0 && (
                <span className="text-xs text-text-tertiary">
                  · Cc {message.cc.map(addressLabel).join(", ")}
                </span>
              )}
              <InjectionChip verdict={message.injectionVerdict} />
              <DeliveryBadge
                status={message.delivery?.status}
                sendAt={message.occurredAt}
                size="md"
              />
              <DeliveryProblemBadge
                problems={message.deliveryProblems}
                recipientCount={
                  1 +
                  (message.additionalTo?.length ?? 0) +
                  message.cc.length +
                  (message.bcc?.length ?? 0)
                }
              />
              {message.state.spamAt && <span className="pt-chip">In Junk</span>}
              {message.state.trashedAt && (
                <span className="pt-chip">In Trash</span>
              )}
            </div>

            <div className="mt-3">
              {message.bodyHtml ? (
                <div
                  className="prose prose-sm max-w-none break-words text-text-primary"
                  dangerouslySetInnerHTML={{
                    __html: sanitizeEmailHtml(message.bodyHtml),
                  }}
                />
              ) : (
                <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-6 text-text-primary">
                  {message.bodyText || "(no text)"}
                </pre>
              )}
            </div>

            {message.attachmentCount ? <Attachments message={message} /> : null}

            <div className="mt-3 flex flex-wrap items-center gap-1">
              <a
                href={messageEmlUrl(message.ref)}
                download
                className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-xs text-text-secondary hover:bg-bg-muted hover:text-text-primary"
              >
                <Download className="h-3.5 w-3.5" />
                Download (.eml)
              </a>
              {onSeparate && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onSeparate}
                  data-testid="case-separate"
                  title="Move this message to a new case. Answers to it will follow it."
                  className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-xs text-text-secondary hover:bg-bg-muted hover:text-text-primary disabled:opacity-50"
                >
                  <Split className="h-3.5 w-3.5" />
                  Start a separate case
                </button>
              )}
            </div>
          </div>
        )}
      </article>
      {lines.map((line) => (
        <CaseHistoryLine key={line.key} line={line} onOpenCase={onOpenCase} />
      ))}
    </div>
  );
}
