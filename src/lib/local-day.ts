/**
 * Days in the user's own time zone, as "YYYY-MM-DD", and the unix seconds
 * they start at. A day with a clock change has 23 or 25 hours, so days are
 * counted on the calendar, never by adding 86,400 seconds.
 */

/** "YYYY-MM-DD" or "" — accepts YYYY/MM/DD and YYYY-M-D too. */
export function validDay(v: string | null | undefined): string {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec((v ?? "").trim());
  if (!m) return "";
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  if (Number.isNaN(d.getTime()) || d.getMonth() !== +m[2] - 1) return "";
  return formatDay(d);
}

function formatDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Unix seconds at local midnight starting a "YYYY-MM-DD" day. */
export function dayStart(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000);
}

/** Unix seconds at the local midnight that ends a "YYYY-MM-DD" day. */
export function nextDayStart(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Math.floor(new Date(y, m - 1, d + 1).getTime() / 1000);
}

/** The local day a unix second falls in. */
export function localDay(t: number): string {
  return formatDay(new Date(t * 1000));
}

/** Not "is it 0:00": where the clocks change at midnight a day starts at 1:00. */
export function isDayStart(t: number): boolean {
  return t === dayStart(localDay(t));
}

/** Whether [after, before) is exactly one local day. */
export function isWholeDay(after: number, before: number): boolean {
  return isDayStart(after) && before === nextDayStart(localDay(after));
}
