import { sendEmail } from "@/lib/api";
import { hasSignedOut, readRecord, type CopyOwner } from "@/lib/draft-copy";

/**
 * A forward is one request per recipient, each with a key of its own that
 * comes from the message's. Its inline box and the full window both send it
 * here, so a retry in either sends nothing twice.
 */

// The recipients that earlier attempts reached, by the message's key.
const reached = new Map<string, Set<string>>();

export const forwardRecipients = (to: string) =>
  to.split(/[,;\s]+/).filter(Boolean);

export const forwardKey = (key: string, to: string) =>
  `${key}:${encodeURIComponent(to)}`;

/** Whether what a composer holds is a forward: by its slot, or its last send. */
export const isForward = (
  owner: CopyOwner | null,
  slot: string,
  key?: string,
): boolean =>
  slot.startsWith("forward:") ||
  (!!key && !!readRecord(owner, key)?.sent?.key.startsWith(`${key}:`));

/** Skips who was reached before. */
export async function sendForward(
  owner: CopyOwner | null,
  key: string,
  recipients: string[],
  { draft, ...message }: Omit<Parameters<typeof sendEmail>[0], "to">,
): Promise<void> {
  const done = reached.get(key) ?? new Set<string>();
  reached.set(key, done);
  for (const to of recipients) {
    if (done.has(to)) continue;
    if (hasSignedOut(owner))
      throw new Error("You signed out before it was sent to everyone.");
    await sendEmail({
      ...message,
      idempotencyKey: forwardKey(key, to),
      // It is a draft until everyone was sent to.
      ...(to === recipients.at(-1) ? { draft } : {}),
      to,
    });
    done.add(to);
  }
}

/** Sent or undone. */
export const endForward = (key: string) => void reached.delete(key);

/**
 * How a failed forward comes back: with its key when it reached someone, also
 * when the server refused the next one, so that they do not get it again.
 */
export function forwardFailure(
  key: string,
  error: unknown,
): { failed: unknown } {
  const reused =
    (error as { code?: unknown } | null)?.code === "IDEMPOTENCY_KEY_REUSED";
  return { failed: reached.get(key)?.size && !reused ? undefined : error };
}
