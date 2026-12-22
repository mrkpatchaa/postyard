import { useEffect, useSyncExternalStore } from "react";
import { fetchCasesByMessage, type CaseOfMessage } from "@/lib/api";
import { useHasCases } from "@/hooks/useCaseCounts";

/**
 * The case a message is in, for the label next to it (docs/cases.md). The
 * messages on screen ask one by one; the questions of one moment go out as
 * one request. Nothing is asked while no inbox uses cases.
 */
const MAX_REFS = 100;

/** `null`: asked, and the message is in no case. */
const known = new Map<string, CaseOfMessage | null>();
const wanted = new Set<string>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
/** Goes up when the answers are forgotten, so late answers are dropped. */
let generation = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

async function flush(): Promise<void> {
  timer = null;
  const refs = [...wanted].slice(0, MAX_REFS);
  for (const ref of refs) wanted.delete(ref);
  if (wanted.size > 0) timer = setTimeout(() => void flush(), 0);
  if (refs.length === 0) return;
  const asked = generation;
  try {
    const { cases } = await fetchCasesByMessage(refs);
    if (asked !== generation) {
      // Forgotten while on its way: asked again, or the labels that wait
      // for it would never come.
      for (const ref of refs) want(ref);
      return;
    }
    const found = new Map(cases.map((entry) => [entry.ref, entry]));
    for (const ref of refs) known.set(ref, found.get(ref) ?? null);
    emit();
  } catch {
    // No label is better than a wrong one; the next look asks again.
  }
}

function want(ref: string): void {
  if (known.has(ref) || wanted.has(ref)) return;
  wanted.add(ref);
  timer ??= setTimeout(() => void flush(), 0);
}

/** Forget every answer: after a case was started, separated or changed. */
export function refreshCaseLabels(): void {
  if (known.size === 0 && listeners.size === 0) return;
  generation += 1;
  known.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The case of the message `ref` (`received:<id>` or `sent:<id>`):
 * `undefined` while unknown or when no inbox uses cases, `null` when the
 * message is in none.
 */
export function useCaseOfMessage(
  ref: string | null | undefined,
): CaseOfMessage | null | undefined {
  const enabled = useHasCases() && Boolean(ref);
  const value = useSyncExternalStore(
    subscribe,
    () => (enabled && ref ? known.get(ref) : undefined),
    () => undefined,
  );
  useEffect(() => {
    if (enabled && ref && value === undefined) want(ref);
  }, [enabled, ref, value]);
  return value;
}
