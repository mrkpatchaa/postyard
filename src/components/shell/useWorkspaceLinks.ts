import { useMemo } from "react";
import { useHasCases } from "@/hooks/useCaseCounts";
import { CASES_LINK, FORK_WORKSPACE_LINKS } from "./fork-nav";
import { WORKSPACE_LINKS, type PageLink } from "./nav";

/** `links` with the Cases page right after Mail. */
function withCases(links: PageLink[]): PageLink[] {
  const mail = links.findIndex((link) => link.id === "mail");
  const at = mail === -1 ? links.length : mail + 1;
  return [...links.slice(0, at), CASES_LINK, ...links.slice(at)];
}

/**
 * The fork's own pages for this user. The Cases page (docs/cases.md) is
 * linked only while an inbox they can open has cases on, so a team that
 * does not use them sees no change.
 */
export function useForkWorkspaceLinks(): PageLink[] {
  const hasCases = useHasCases();
  return useMemo(
    () => (hasCases ? withCases(FORK_WORKSPACE_LINKS) : FORK_WORKSPACE_LINKS),
    [hasCases],
  );
}

/** Every workspace page for this user, as the rail and the palette list them. */
export function useWorkspaceLinks(): PageLink[] {
  const hasCases = useHasCases();
  return useMemo(
    () => (hasCases ? withCases(WORKSPACE_LINKS) : WORKSPACE_LINKS),
    [hasCases],
  );
}
