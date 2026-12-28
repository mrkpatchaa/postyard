// docs/appearance.md: the Outlook layout's Date refiner and its search text.
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SearchRefiners from "../SearchRefiners";
import { parseSearchQuery } from "../lib";
import type { OutlookMail } from "../useOutlookMail";

/** The refiners on a search text they edit, as on the mail page. */
function Harness({ query }: { query: string }) {
  const [q, setQuery] = useState(query);
  const mail = {
    parsed: parseSearchQuery(q),
    setQuery,
    list: { stats: null },
  } as unknown as OutlookMail;
  return (
    <>
      <output>{q}</output>
      <SearchRefiners mail={mail} />
    </>
  );
}

const query = () => screen.getByRole("status").textContent;
/** The Date refiner comes after Has attachments; its name is the label. */
const dateButton = () =>
  screen.getByRole("button", { name: "Has attachments" })
    .nextElementSibling as HTMLElement;

function pick(entry: string) {
  fireEvent.keyDown(dateButton(), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: entry }));
}

describe("the Date refiner", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "America/New_York");
    vi.useFakeTimers({ toFake: ["Date"] });
    // Friday 6 November 2026, 23:30, already the 7th in UTC. The clocks went
    // back on the 1st, so 7 times 24 hours ago is 0:30 on 31 October.
    vi.setSystemTime(new Date("2026-11-07T04:30:20Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["Any time", "from:ana hello"],
    ["Last 24 hours", "from:ana received>=2026-11-05T23:30 hello"],
    ["Last 7 days", "from:ana received>=2026-10-30 hello"],
    ["Last 30 days", "from:ana received>=2026-10-07 hello"],
    ["Last year", "from:ana received>=2025-11-06 hello"],
  ])("%s replaces only the dates in the search", (entry, expected) => {
    render(<Harness query="from:ana received:2026-10-02 hello" />);
    pick(entry);
    expect(query()).toBe(expected);
    // Another refiner leaves the new dates alone.
    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    expect(query()).toBe(expected.replace("from:ana", "from:ana isread:no"));
  });

  it("names the days and times the search covers", () => {
    const day = (d: number) =>
      new Date(2026, 2, d).toLocaleString([], {
        month: "short",
        day: "numeric",
      });
    const time = (d: number, h: number, min: number) =>
      new Date(2026, 2, d, h, min).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    for (const [q, label] of [
      ["hello", "Date"],
      ["received:2026-03-08", `On ${day(8)}`],
      ["received>2026-03-07 received<2026-03-09", `On ${day(8)}`],
      ["received>=2026-03-07 received<=2026-03-08", `${day(7)} – ${day(8)}`],
      ["received>=2026-03-08", `Since ${day(8)}`],
      ["received>2026-03-08", `Since ${day(9)}`],
      ["received<=2026-03-08", `Until ${day(8)}`],
      ["received<2026-03-08", `Until ${day(7)}`],
      ["received>=2026-03-08T14:30", `Since ${time(8, 14, 30)}`],
      ["received<=2026-03-08T14:30", `Until ${time(8, 14, 30)}`],
      [
        "received>=2026-03-07T09:15 received<=2026-03-08",
        `${time(7, 9, 15)} – ${day(8)}`,
      ],
    ]) {
      const { unmount } = render(<Harness query={q} />);
      expect(dateButton().textContent, q).toBe(label);
      unmount();
    }
  });
});
