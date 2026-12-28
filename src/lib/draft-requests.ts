import {
  deleteDraft,
  fetchDraft,
  publishDraft,
  saveDraft,
  type Draft,
  type DraftInput,
} from "@/lib/api";
import { hasSignedOut, type CopyOwner } from "@/lib/draft-copy";

/**
 * Makes a request only while the user it is for is signed in: afterwards it
 * would use the cookies there are by then, which can be another user's (a
 * sign-in in another tab).
 */
async function asOwner<T>(
  owner: CopyOwner | null,
  request: () => Promise<T>,
): Promise<T> {
  if (hasSignedOut(owner)) throw new Error("Signed out");
  return request();
}

/**
 * The composers' draft requests. Each checks the sign-in right before it is
 * made, whatever its caller waited for since its own check.
 */
export const drafts = {
  get: (owner: CopyOwner | null, contextKey: string) =>
    asOwner(owner, () => fetchDraft(contextKey)),
  save: (owner: CopyOwner | null, input: DraftInput) =>
    asOwner(owner, () => saveDraft(input)),
  /** With `onlyIf`, only while the draft still is that version. */
  delete: (owner: CopyOwner | null, contextKey: string, onlyIf?: Draft) =>
    asOwner(owner, () =>
      onlyIf ? deleteDraft(contextKey, onlyIf) : deleteDraft(contextKey),
    ),
  publish: (owner: CopyOwner | null, contextKey: string) =>
    asOwner(owner, () => publishDraft(contextKey)),
};
