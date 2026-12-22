import type { CaseEvent, CaseStatus, CaseView, InboxAssignee } from "@/lib/api";

/** The words the Cases page uses for statuses, views and history lines. */
export const STATUS_LABEL: Record<CaseStatus, string> = {
  open: "Open",
  waiting: "Waiting",
  done: "Done",
};

/** `pt-chip` tone of a status. */
export const STATUS_TONE: Record<CaseStatus, string> = {
  open: "accent",
  waiting: "info",
  done: "ok",
};

export const CASE_VIEWS: Array<{ id: CaseView; label: string; hint: string }> =
  [
    { id: "open", label: "Open", hint: "Waiting for the team" },
    { id: "mine", label: "Mine", hint: "Open and assigned to you" },
    { id: "unassigned", label: "Unassigned", hint: "Open, with no owner" },
    { id: "waiting", label: "Waiting", hint: "Waiting for the customer" },
    { id: "snoozed", label: "Snoozed", hint: "Hidden until a set time" },
    { id: "done", label: "Done", hint: "Resolved" },
  ];

export function isCaseView(value: string | null): value is CaseView {
  return CASE_VIEWS.some((view) => view.id === value);
}

export function dateTime(timestamp: number): string {
  return new Date(timestamp * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "5 min", "3 h", "2 d": how long ago `timestamp` was. */
export function age(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now / 1000 - timestamp) / 60));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

const ORIGIN_LABEL: Record<string, string> = {
  customer: "The customer",
  auto_response: "An automatic answer",
  web: "A teammate",
  jmap: "A mail client",
  mailbox: "The mailbox",
  api: "The API",
  mcp: "An MCP client",
  agent: "The agent",
  rule: "A rule",
  system: "Postyard",
};

function who(event: CaseEvent): string {
  return event.actor?.name ?? ORIGIN_LABEL[event.origin] ?? "Someone";
}

function userName(id: string | null, assignees: InboxAssignee[]): string {
  const user = assignees.find((entry) => entry.id === id);
  return user ? user.name || user.email : "a teammate";
}

/** The owner's name; null when the case has none. */
export function ownerLabel(
  userId: string | null,
  assignees: InboxAssignee[],
): string | null {
  if (!userId) return null;
  const user = assignees.find((entry) => entry.id === userId);
  // The list of teammates may still be on its way.
  return user ? user.name || user.email : "Assigned";
}

function asStatus(value: string | null): CaseStatus | null {
  return value === "open" || value === "waiting" || value === "done"
    ? value
    : null;
}

/**
 * One history line in words, or null for a line that says nothing the
 * message next to it does not (customer mail on a case that was open).
 * `linkCaseId` is the other case of a separation.
 */
export function eventLine(
  event: CaseEvent,
  assignees: InboxAssignee[],
): { text: string; linkCaseId?: string } | null {
  switch (event.type) {
    case "created":
      if (event.origin === "customer") return { text: "Case opened" };
      return event.from
        ? {
            text: `${who(event)} started this case with messages of another`,
            linkCaseId: event.from,
          }
        : { text: `${who(event)} started this case` };
    case "customer_replied":
      return event.from && event.from !== "open"
        ? { text: "The customer answered: open again" }
        : null;
    case "replied": {
      const to = asStatus(event.to);
      if (!to) return { text: `${who(event)} replied` };
      return event.from === event.to
        ? { text: `${who(event)} replied: still ${STATUS_LABEL[to]}` }
        : { text: `${who(event)} replied: ${STATUS_LABEL[to]}` };
    }
    case "status_changed": {
      const to = asStatus(event.to);
      if (to === "done") return { text: `${who(event)} resolved the case` };
      if (to === "open") return { text: `${who(event)} reopened the case` };
      return { text: `${who(event)} set the case to Waiting` };
    }
    case "assigned":
      return event.to
        ? {
            text: `${who(event)} assigned the case to ${userName(event.to, assignees)}`,
          }
        : { text: `${who(event)} removed the owner` };
    case "snoozed": {
      const until = Number(event.to);
      return {
        text: Number.isFinite(until)
          ? `${who(event)} snoozed the case until ${dateTime(until)}`
          : `${who(event)} snoozed the case`,
      };
    }
    case "unsnoozed":
      return {
        text:
          event.origin === "customer"
            ? "Woken by the customer's message"
            : `${who(event)} woke the case`,
      };
    case "separated":
      return {
        text: `${who(event)} moved messages to a new case`,
        linkCaseId: event.to ?? undefined,
      };
    default:
      return null;
  }
}
