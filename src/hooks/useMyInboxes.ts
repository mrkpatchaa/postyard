import { useCallback, useEffect, useState } from "react";
import { fetchStats } from "@/lib/api";

/**
 * The inbox addresses the signed-in user may use (every inbox for an admin).
 * `inboxes` is null until they are loaded; `failed` says the load failed, so
 * a page never mistakes that for a user without inboxes.
 */
export function useMyInboxes(enabled = true) {
  const [inboxes, setInboxes] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setFailed(false);
    fetchStats()
      .then((stats) => !cancelled && setInboxes(stats.recipients))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [enabled, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { inboxes, failed, retry };
}
