/**
 * Where to go after signing in: the page `AuthGuard` sent the person here from
 * (kept in the router's state, never in the URL), or the inbox. Only a path of
 * this site counts: an address like `//example.com/x` is a path here, and
 * another site once it is navigated to.
 */
export function signInTarget(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  if (typeof from !== "string") return "/";
  try {
    const url = new URL(from, window.location.origin);
    if (url.origin !== window.location.origin) return "/";
    if (url.pathname.startsWith("//")) return "/";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/";
  }
}
