/**
 * The recent searches of the Gmail and Outlook layouts, kept in this browser
 * for one person: a query often names somebody. They go when that person signs
 * out or another one signs in, also after a sign-in that just expired.
 */
const KEYS = {
  gmail: "saasmail.gmail.recentSearches",
  outlook: "saasmail.outlook.recentSearches",
};
const OWNER_KEY = "postyard:recent-searches-of";

type Layout = keyof typeof KEYS;

// Who is signed in here. Another tab can be someone else's by now.
let person: string | undefined;

/** Called with every session that is read (auth-client.ts). */
export function keepSearchesFor(userId: string): void {
  person = userId;
  try {
    if (localStorage.getItem(OWNER_KEY) === userId) return;
    clear();
    localStorage.setItem(OWNER_KEY, userId);
  } catch {
    // Storage is blocked: nothing is kept.
  }
}

/** This person signed out. */
export function forgetSearches(): void {
  person = undefined;
  try {
    clear();
  } catch {
    // Storage is blocked: nothing was kept.
  }
}

function clear(): void {
  for (const key of [OWNER_KEY, ...Object.values(KEYS)])
    localStorage.removeItem(key);
}

const isOurs = () =>
  person !== undefined && localStorage.getItem(OWNER_KEY) === person;

export function readRecentSearches(layout: Layout): string[] {
  try {
    if (!isOurs()) return [];
    const list = JSON.parse(localStorage.getItem(KEYS[layout]) ?? "[]");
    return Array.isArray(list) ? list.filter((q) => typeof q === "string") : [];
  } catch {
    return [];
  }
}

export function writeRecentSearches(layout: Layout, list: string[]): void {
  try {
    if (isOurs()) localStorage.setItem(KEYS[layout], JSON.stringify(list));
  } catch {
    // Storage is blocked or full: the search itself still works.
  }
}
