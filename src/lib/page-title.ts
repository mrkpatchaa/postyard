import { useEffect } from "react";
import { crumbsFor } from "@/components/shell/nav";
import { useBranding } from "@/lib/branding";
import { useUiTheme } from "@/lib/preferences";

/**
 * The name of an inbox page. Only the folder counts: a query can hold
 * somebody's mail address.
 */
export function inboxTitle(params: URLSearchParams): string {
  // A conversation in a window of its own (the Outlook layout).
  if (params.get("popout") === "1") return "Message";
  const label = crumbsFor("/", params)[1].label;
  // A folder that only the Outlook layout knows, such as Deleted Items.
  const folder = params.get("folder");
  return label === "Inbox" && folder && folder !== "inbox" ? "Mail" : label;
}

/**
 * "Templates - Acme Mail" in the tab. The name is the matched route's `handle`
 * (App.tsx): one of our own words or `inboxTitle`, never a part of the
 * address. A path or query can hold a token or somebody's mail address, and
 * titles end up in the browser's history.
 */
export function usePageTitle(handle: unknown, search: string): void {
  const { brandName, loaded } = useBranding();
  const ui = useUiTheme();
  const isInbox = handle === inboxTitle;
  const name = isInbox ? inboxTitle(new URLSearchParams(search)) : handle;
  // The Gmail inbox writes its own title, with the unread count (GmailInbox).
  const skip = !loaded || (ui === "gmail" && isInbox);
  const title = `${name} - ${brandName}`;

  useEffect(() => {
    if (!skip) document.title = title;
  }, [skip, title]);
}
