import { createAuthClient } from "better-auth/react";
import { adminClient } from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { endOtherSignIn, endSignIn } from "@/lib/draft-copy";
import { SIGN_IN_OVER_EVENT, setPageUser } from "@/lib/page-user";
import { forgetSearches, keepSearchesFor } from "@/lib/recent-searches";
import { endHolds } from "@/lib/undo-send";

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: "/api/auth",
  // oauthProviderClient forwards the signed `oauth_query` from the URL on
  // consent requests; without it the consent endpoint has no pending
  // authorization request to act on.
  plugins: [adminClient(), passkeyClient(), oauthProviderClient()],
});

export const { signIn, signUp, useSession } = authClient;

/** Signs out, and takes the unsent text and the recent searches along. */
export async function signOut() {
  const result = await endSignIn(() => authClient.signOut());
  if (!result.error) forgetSearches();
  return result;
}

// Another tab can sign this user out, or another user in, which changes the
// cookies here too. What waits to be sent goes back to its composer then, and
// the text stays in this tab for its author. A session that could not be read
// has an error: that can be a lost connection, and changes nothing.
let lastUserId: string | undefined;
authClient.$store.listen("session", (value: unknown) => {
  const { data, error, isPending } = value as ReturnType<typeof useSession>;
  const userId = data?.user.id;
  if (!userId) {
    if (lastUserId && !error && !isPending) endHolds();
    return;
  }
  keepSearchesFor(userId);
  if (lastUserId && lastUserId !== userId) {
    endHolds();
    endOtherSignIn();
  }
  lastUserId = userId;
  setPageUser(userId);
});
window.addEventListener(SIGN_IN_OVER_EVENT, () =>
  authClient.$store.notify("$sessionSignal"),
);
