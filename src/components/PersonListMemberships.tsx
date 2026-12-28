import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchListMemberships, type ListMembershipSummary } from "@/lib/api";

/** The kind of `pt-chip` for each status. */
const STATUS_STYLE: Record<ListMembershipSummary["status"], string> = {
  subscribed: "ok",
  unsubscribed: "",
};

/**
 * Which newsletter lists this correspondent is on.
 *
 * Renders nothing when there are none — most people in an inbox are not
 * subscribers, and an empty section on every profile is noise. It also stays
 * silent on failure: a caller without list access should see the person, not
 * an error about a feature they cannot use.
 */
export default function PersonListMemberships({ email }: { email: string }) {
  const [items, setItems] = useState<ListMembershipSummary[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetchListMemberships(email)
      .then((r) => {
        if (!cancelled) setItems(r.items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [email]);

  if (items.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] uppercase tracking-wide text-text-tertiary">
        Lists
      </span>
      {items.map((m) => (
        <Link
          key={m.listId}
          to={`/lists/${m.listId}`}
          className={`pt-chip wrap ${STATUS_STYLE[m.status]}`}
          title={`${m.listName} — ${m.status}`}
        >
          {m.listName}
        </Link>
      ))}
    </div>
  );
}
