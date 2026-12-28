/**
 * Whose page this is. The cookies are the browser's: in another tab, this user
 * can have signed out, or someone else in. A request that carries what someone
 * wrote names them, and the server refuses it when that is not who is signed
 * in.
 */
const HEADER = "X-Expected-User";
let userId: string | undefined;

export function setPageUser(id: string | undefined): void {
  userId = id;
}

/** `author`: who wrote it, when the page can have changed hands since. */
export const asPageUser = (author = userId): Record<string, string> =>
  author ? { [HEADER]: author } : {};

export const namesPageUser = (init?: RequestInit): boolean =>
  new Headers(init?.headers).has(HEADER);

/** The server's answer when the request was for another sign-in, or for none. */
export function isOtherSignIn(error: unknown): boolean {
  // Read by shape, as in sendKeyProblem.
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  return status === 401 || code === "OTHER_SIGN_IN";
}

/** Such an answer came: the page looks at its session again. */
export const SIGN_IN_OVER_EVENT = "postyard:sign-in-over";
