import { useEffect, useRef } from "react";

/**
 * Short messages for screen readers, spoken by the shell's LiveRegion. They
 * wait until nothing has changed for half a second. Only counts: never the
 * text of a mail.
 */
type Kind = "mail" | "results" | "selected";

const SETTLE_MS = 500;
const CLEARED = "Selection cleared";
const waiting = new Map<Kind, string>();
/** The last words were how many rows are selected. */
let saidSelected = false;
let newMail = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let speak: ((text: string) => void) | null = null;

function flush() {
  const text = [...waiting.values()].join(". ");
  const selected = waiting.get("selected");
  if (selected) saidSelected = selected !== CLEARED;
  waiting.clear();
  newMail = 0;
  if (text) speak?.(text);
}

/** Replaces what waits under `kind`; null takes it back. */
function announce(kind: Kind, text: string | null): void {
  if (text) waiting.set(kind, text);
  else if (!waiting.delete(kind)) return;
  clearTimeout(timer);
  timer = setTimeout(flush, SETTLE_MS);
}

const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function announceNewMail(): void {
  newMail++;
  announce("mail", count(newMail, "new message", "new messages"));
}

/** Says how many rows are selected, when that changes, and when none is left. */
export function useAnnounceSelected(n: number): void {
  useEffect(() => {
    if (n > 0) announce("selected", `${n.toLocaleString()} selected`);
    else announce("selected", saidSelected ? CLEARED : null);
  }, [n]);
  useEffect(
    () => () => {
      announce("selected", null);
      // The list is gone, and its count with it.
      if (saidSelected) speak?.("");
      saidSelected = false;
    },
    [],
  );
}

/**
 * Says how many results a search has, once per search and count. `more`: the
 * total is not known, only that there are more than `total`.
 */
export function useAnnounceResults(
  search: string,
  loading: boolean,
  total: number,
  more = false,
): void {
  const said = useRef("");
  useEffect(() => {
    if (!search) said.current = "";
    if (!search || loading) {
      // The count of the search before this one: not said, so say it later.
      if (waiting.has("results")) said.current = "";
      announce("results", null);
      return;
    }
    const text = `${more ? "More than " : ""}${count(total, "result", "results")}`;
    const key = `${search}\n${text}`;
    if (said.current === key) return;
    said.current = key;
    announce("results", text);
  }, [search, loading, total, more]);
  useEffect(() => () => announce("results", null), []);
}

/** The shell's live region listens here. */
export function onAnnounce(listener: (text: string) => void): () => void {
  speak = listener;
  return () => {
    if (speak === listener) speak = null;
  };
}
