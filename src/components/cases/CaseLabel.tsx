import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { LifeBuoy } from "lucide-react";
import { fetchCasesByMessage, startCase } from "@/lib/api";
import { refreshCaseCounts } from "@/hooks/useCaseCounts";
import { refreshCaseLabels, useCaseOfMessage } from "@/hooks/useCaseOfMessage";
import { showToast } from "@/lib/toast";
import { STATUS_LABEL, STATUS_TONE } from "./case-text";

interface CaseLabelProps {
  /** `received:<id>` or `sent:<id>`. */
  messageRef: string;
  /**
   * Offer "Start a case" for a message that is in none: for received mail of
   * an inbox with cases, outside Junk and Trash (docs/cases.md).
   */
  offerStart?: boolean;
  className?: string;
}

/**
 * The support case a message is in, as a small link to it. Shows nothing
 * for a message without a case, and asks nothing while no inbox uses cases.
 */
export default function CaseLabel({
  messageRef,
  offerStart = false,
  className = "",
}: CaseLabelProps) {
  const found = useCaseOfMessage(messageRef);

  if (found) {
    return (
      <Link
        to={`/cases/${encodeURIComponent(found.caseId)}`}
        data-testid="message-case-label"
        data-case-status={found.status}
        title="Open the support case this message is in"
        className={`pt-chip ${STATUS_TONE[found.status]} shrink-0 hover:underline ${className}`}
      >
        <LifeBuoy size={10} aria-hidden="true" />
        Case: {STATUS_LABEL[found.status]}
      </Link>
    );
  }

  if (found !== null || !offerStart) return null;
  return <StartCase messageRef={messageRef} className={className} />;
}

/** Apart, so that a message without a label needs no router around it. */
function StartCase({
  messageRef,
  className,
}: {
  messageRef: string;
  className: string;
}) {
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);

  async function start() {
    setStarting(true);
    try {
      // Someone else may have put it in a case since the label was read,
      // and starting one then would take it out of theirs.
      const now = await fetchCasesByMessage([messageRef]);
      if (now.cases.length > 0) {
        refreshCaseLabels();
        showToast({
          kind: "info",
          message: "This message is in a case already",
        });
        return;
      }
      const started = await startCase([messageRef]);
      refreshCaseLabels();
      refreshCaseCounts();
      showToast({
        kind: "success",
        message: "Case started",
        action: {
          label: "Open",
          onClick: (dismiss) => {
            dismiss();
            navigate(`/cases/${encodeURIComponent(started.case.id)}`);
          },
        },
      });
    } catch (error) {
      showToast({
        kind: "error",
        message: "Couldn’t start a case",
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setStarting(false);
    }
  }

  return (
    <button
      type="button"
      data-testid="message-start-case"
      disabled={starting}
      onClick={() => void start()}
      title="This message is in no support case. Start one for it."
      className={`pt-chip shrink-0 hover:bg-bg-muted disabled:opacity-50 ${className}`}
    >
      <LifeBuoy size={10} aria-hidden="true" />
      {starting ? "Starting…" : "Start a case"}
    </button>
  );
}
