import { fetchGroupedPeople, type GroupedItem } from "@/lib/api";
import { showToast } from "@/lib/toast";

/** Why archive and snooze are off for a row that holds only sent mail. */
export const SENT_ONLY_HINT = "Sent mail stays in Sent";

/**
 * Whether archive and snooze do anything on a row: both act on received mail
 * only (docs/mailbox-state.md § Rows in the inbox list). An unknown
 * `hasReceived` counts as yes. So does a row in Trash, whose received mail
 * the field leaves out.
 */
export function canArchiveRow(
  row: Pick<GroupedItem, "hasReceived"> & { trashedAt?: number | null },
): boolean {
  return row.hasReceived !== false || !!row.trashedAt;
}

/** The rows archive or snooze acts on; says why in a toast when none is. */
export function archivableRows<T extends GroupedItem>(rows: T[]): T[] {
  const out = rows.filter(canArchiveRow);
  if (rows.length > 0 && out.length === 0)
    showToast({ kind: "info", message: SENT_ONLY_HINT });
  return out;
}

/** `hasReceived` for a person opened by link, whose row is not in the list. */
export async function fetchHasReceived(
  personId: string,
): Promise<boolean | undefined> {
  try {
    const { data } = await fetchGroupedPeople({ personId, limit: 1 });
    return data[0]?.hasReceived;
  } catch {
    return undefined;
  }
}
