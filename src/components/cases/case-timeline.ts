import type { CaseDetail, InboxAssignee, MailMessage } from "@/lib/api";
import { eventLine } from "./case-text";

/** One line of a case's history, in words. */
export interface TimelineLine {
  key: string;
  text: string;
  /** The other case of a separation. */
  linkCaseId?: string;
  at: number;
}

export type TimelineItem =
  | { kind: "message"; message: MailMessage; lines: TimelineLine[] }
  | { kind: "line"; line: TimelineLine };

/**
 * A case as one column, oldest first: its messages, each with the history
 * lines it caused under it (the customer answered, a reply was delivered),
 * and the other lines (an owner, a snooze, a status set by hand) between
 * the messages, by time.
 */
export function buildTimeline(
  detail: CaseDetail,
  assignees: InboxAssignee[],
): TimelineItem[] {
  const own = new Map<string, TimelineLine[]>(
    detail.messages.map((message) => [message.ref, []]),
  );
  const free: TimelineLine[] = [];
  for (const event of detail.events) {
    const said = eventLine(event, assignees);
    if (!said) continue;
    const line = { key: `event-${event.id}`, at: event.at, ...said };
    // A line of a message that left the case is placed by time.
    const under = event.messageRef ? own.get(event.messageRef) : undefined;
    if (under) under.push(line);
    else free.push(line);
  }

  const items: TimelineItem[] = [];
  let next = 0;
  for (const message of detail.messages) {
    while (next < free.length && free[next].at < message.occurredAt) {
      items.push({ kind: "line", line: free[next++] });
    }
    items.push({
      kind: "message",
      message,
      lines: own.get(message.ref) ?? [],
    });
  }
  while (next < free.length) items.push({ kind: "line", line: free[next++] });
  return items;
}
