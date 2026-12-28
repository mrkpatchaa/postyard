import { useState } from "react";
import {
  fetchInboxConversationState,
  updateInboxSettings,
  type AdminInbox,
} from "@/lib/api";
import { refreshCaseCounts } from "@/hooks/useCaseCounts";
import { refreshCaseLabels } from "@/hooks/useCaseOfMessage";
import { cn } from "@/lib/utils";

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** What the confirmation says turning cases on or off does. */
export function casesConsequences(
  on: boolean,
  cleared: { assigned: number; snoozed: number },
): string {
  if (!on) {
    return [
      "Stop using support cases in this inbox?",
      "",
      "• Its cases are kept, hidden. Turning cases on again shows them again.",
      "• Mail received while cases are off gets no case.",
      "• Owner and snooze go back to conversations, starting empty.",
    ].join("\n");
  }
  const owners =
    cleared.assigned > 0
      ? `${plural(cleared.assigned, "conversation loses its owner", "conversations lose their owner")}`
      : "No conversation has an owner to lose";
  const snoozes =
    cleared.snoozed > 0
      ? `${plural(cleared.snoozed, "snoozed conversation comes", "snoozed conversations come")} back now`
      : "no conversation is snoozed";
  return [
    "Use support cases in this inbox?",
    "",
    "• Each new customer request becomes a case with its own status, owner and snooze, on the Cases page.",
    `• ${owners}, and ${snoozes}: from here on, owner and snooze belong to a case.`,
    "• Mail already in the inbox gets no case. Open one from a message with “Start a case”.",
  ].join("\n");
}

interface Props {
  inbox: AdminInbox;
  onChange: (next: Pick<AdminInbox, "casesEnabled">) => void;
}

/**
 * The inbox's "Support cases" switch (docs/cases.md). Turning it on clears
 * the inbox's conversation owners and snoozes, so the confirmation counts
 * them first.
 */
export default function CasesControl({ inbox, onChange }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = inbox.casesEnabled;

  async function toggle() {
    const next = !on;
    setBusy(true);
    setError(null);
    try {
      const cleared = next
        ? await fetchInboxConversationState(inbox.email)
        : { assigned: 0, snoozed: 0 };
      if (!window.confirm(casesConsequences(next, cleared))) return;
      const saved = await updateInboxSettings(inbox.email, {
        casesEnabled: next,
      });
      onChange({ casesEnabled: saved.casesEnabled });
      refreshCaseCounts();
      refreshCaseLabels();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not change the setting",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 max-w-[220px] space-y-1">
      <label className="flex items-center gap-2 text-[11px] font-medium text-text-secondary pointer-coarse:min-h-11">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={`Support cases ${inbox.email}`}
          data-testid="inbox-cases-toggle"
          disabled={busy}
          onClick={() => void toggle()}
          className={cn(
            "relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-60",
            on ? "bg-text-primary" : "bg-bg-muted ring-1 ring-border",
          )}
        >
          <span
            className={cn(
              "absolute left-0 top-0.5 h-4 w-4 rounded-full bg-card shadow-sm transition-transform",
              on ? "translate-x-4" : "translate-x-0.5",
            )}
          />
        </button>
        Support cases
      </label>
      <p className="text-[11px] font-light leading-snug text-text-tertiary">
        Each customer request gets its own status, owner and snooze.
      </p>
      {error && (
        <p
          role="alert"
          data-testid="inbox-cases-error"
          className="text-[11px] leading-snug text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}
