/** The page or API of an invitation, open tracking and click tracking. */
const TOKEN_PATH =
  /^\/+(api\/+invites(?!\/+accept\/*$)|invite|track\/+(?:open|click))\/+[^/]/i;

/**
 * A line of Hono's request logger (`<-- GET /path`, `--> GET /path 200 5ms`)
 * without what an address can carry: any query string (unsubscribe tokens,
 * OAuth codes, search text) and the token in an invitation or tracking path,
 * for which it names the route. The path is compared decoded, because the
 * routers decode it too, and without regard to case, because the page router
 * ignores that. A path that cannot be decoded is left out.
 */
export function safeRequestLine(line: string): string {
  return line.replace(
    /^(\S+ \S+ )(\S+)/,
    (_, start: string, address: string) => {
      const [path] = address.split(/[?#]/, 1);
      let decoded: string;
      try {
        decoded = decodeURIComponent(path);
      } catch {
        return `${start}(unreadable path)`;
      }
      const route = TOKEN_PATH.exec(decoded)?.[1];
      if (route) {
        return `${start}/${route.toLowerCase().replace(/\/+/g, "/")}/:token`;
      }
      return start + path + (path === address ? "" : "?…");
    },
  );
}
