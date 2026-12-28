import { useCallback, useRef } from "react";
import {
  fetchGroupedPeople,
  type GroupedPerson,
  type MailFolder,
  type MailItemRef,
} from "@/lib/api";

/**
 * Reads one row's unread count again, as the open folder counts it, without
 * reloading the list: a list of unread mail would lose the row being read.
 */
export function useUnreadCount(folder: MailFolder, recipient?: string) {
  const view = useRef("");
  view.current = `${folder}|${recipient ?? ""}`;
  const newest = useRef(new Map<string, number>());
  const changes = useRef(new Map<string, number>());

  /** These rows were marked read or unread as a whole: no older count counts. */
  const readStateChanged = useCallback((rows: MailItemRef[]) => {
    for (const { type, id } of rows)
      if (type === "person")
        changes.current.set(id, (changes.current.get(id) ?? 0) + 1);
  }, []);

  /**
   * Call it before marking messages read, and what it returns after that. The
   * count is null when the row isn't in the folder, the request failed, or
   * something newer overtook it: a reload or change of the row, another folder.
   */
  const startCount = useCallback(
    (person: GroupedPerson) => {
      const change = changes.current.get(person.id);
      return async (): Promise<number | null> => {
        const n = (newest.current.get(person.id) ?? 0) + 1;
        newest.current.set(person.id, n);
        try {
          const { data } = await fetchGroupedPeople({
            folder,
            recipient,
            personId: person.id,
            limit: 1,
          });
          if (
            newest.current.get(person.id) !== n ||
            changes.current.get(person.id) !== change ||
            view.current !== `${folder}|${recipient ?? ""}`
          )
            return null;
          return data[0]?.unreadCount ?? null;
        } catch {
          return null;
        }
      };
    },
    [folder, recipient],
  );

  return { startCount, readStateChanged };
}
