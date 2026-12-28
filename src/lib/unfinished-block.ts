import { ApiError } from "@/lib/api";
import { showToast } from "@/lib/toast";

/** The block is in force, only its unread mail was not marked as read. */
export function isUnfinishedBlock(err: unknown): boolean {
  return err instanceof ApiError && err.code === "MARK_READ_FAILED";
}

/** Says so, and how to finish it. */
export function showUnfinishedBlock(senders: string[]): void {
  showToast({
    kind: "error",
    message: "Blocked, but unread mail is still counted",
    description: `Add them again on the Blocklist page to finish: ${senders.join(", ")}`,
    durationMs: 0,
  });
}
