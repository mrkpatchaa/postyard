// Answers for a long conversation can cross: new mail reloads the first page
// while an older page is on its way, messages are deleted in between, and
// another person is opened (docs/mailbox-state.md § Reading a conversation).
// Whatever the order, what is on screen must be the newest part of that
// person's mail, without a gap, and older mail must stay reachable.
import { describe, it, expect } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useTimeline } from "@/hooks/useTimeline";
import type { Timeline } from "@/lib/timeline";
import type { Email } from "@/lib/api";

const PAGE = 4;

/** A small seeded generator, so a failing round can be run again. */
function random(seed: number) {
  let s = seed;
  return (below: number) => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return Math.floor((s / 2147483648) * below);
  };
}

/** One person's mail, paged as the server does it: newest first, then id. */
class Mailbox {
  mail: Email[] = [];
  private clock = 100;
  constructor(private name: string) {}

  receive(count: number, rand: (below: number) => number) {
    this.clock++;
    for (let n = 0; n < count; n++) this.add(rand);
  }

  private add(rand: (below: number) => number) {
    // Often the same second as the message before.
    this.clock += rand(2);
    const id = `${this.name}${String(rand(1000)).padStart(3, "0")}-${this.mail.length}-${this.clock}`;
    const type = rand(4) === 0 ? "sent" : "received";
    this.mail.push({ id, type, timestamp: this.clock } as Email);
    this.mail.sort(
      (a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1),
    );
  }

  page(cursor?: string): Timeline {
    const [at, id] = cursor?.split("|") ?? [];
    const rest = cursor
      ? this.mail.filter(
          (e) =>
            e.timestamp < Number(at) ||
            (e.timestamp === Number(at) && e.id < id!),
        )
      : this.mail;
    const emails = rest.slice(0, PAGE);
    const last = emails.at(-1);
    return {
      emails,
      nextCursor:
        rest.length > PAGE && last ? `${last.timestamp}|${last.id}` : null,
    };
  }
}

const ids = (emails: Email[]) => emails.map((e) => e.id);

describe("useTimeline with answers that cross", () => {
  it("always ends on the newest part of the open person's mail, without a gap", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = random(seed);
      const people = [new Mailbox("a"), new Mailbox("b")];
      for (const p of people) p.receive(14, rand);
      let open = people[0];
      const shownAsOlder: string[] = [];
      const { result, unmount } = renderHook(() =>
        useTimeline<Timeline>({
          onOlder: (pages) =>
            shownAsOlder.push(...pages.flatMap((p) => ids(p.emails))),
        }),
      );

      // Every request waits here and answers with the mail of when it was sent.
      const waiting: (() => void)[] = [];
      const fetchOf = (box: Mailbox) => (cursor?: string) => {
        const answer = box.page(cursor);
        const fails = rand(8) === 0;
        return new Promise<Timeline>((resolve, reject) =>
          waiting.push(() => (fails ? reject(new Error()) : resolve(answer))),
        );
      };
      const loadFirst = () =>
        void result.current.loadFirst(fetchOf(open)).catch(() => {});
      const answerOne = () => waiting.splice(rand(waiting.length), 1)[0]?.();

      await act(async () => loadFirst());
      for (let step = 0; step < 40; step++) {
        await act(async () => {
          const todo = rand(12);
          if (todo < 6) answerOne();
          else if (todo < 8) void result.current.loadOlder();
          else if (todo < 10) {
            open.receive(1 + rand(6), rand);
            loadFirst();
          } else if (todo === 10 && result.current.emails.length > 1) {
            const gone = result.current.emails[rand(2)].id;
            open.mail = open.mail.filter((e) => e.id !== gone);
            result.current.setEmails((prev) =>
              prev.filter((e) => e.id !== gone),
            );
          } else if (todo === 11) {
            open = people[rand(2)];
            result.current.reset();
            loadFirst();
          }
        });
        const seen = ids(result.current.emails);
        expect(new Set(seen).size, `seed ${seed}: twice`).toBe(seen.length);
        // `onOlder` marks messages read, so it may only name shown ones.
        const mine = new Set(ids(open.mail));
        for (const id of seen)
          expect(mine.has(id), `seed ${seed}: ${id} not in this mail`).toBe(
            true,
          );
        for (const id of shownAsOlder)
          expect(
            seen.includes(id) || !mine.has(id),
            `seed ${seed}: ${id} reported but not shown`,
          ).toBe(true);
        shownAsOlder.length = 0;
      }

      while (waiting.length) await act(async () => answerOne());
      // A colleague deletes a new message. One last read that works, then the
      // start of the mail must be there.
      open.mail.splice(rand(2), 1);
      await act(async () => {
        await result.current.loadFirst(async (cursor) => open.page(cursor));
      });
      const shown = ids(result.current.emails);
      expect(shown, `seed ${seed}`).toEqual(
        ids(open.mail).slice(0, shown.length),
      );
      while (result.current.hasOlder) {
        const before = result.current.emails.length;
        await act(() => result.current.loadOlder());
        expect(
          result.current.emails.length,
          `seed ${seed}: an older page adds messages`,
        ).toBeGreaterThan(before);
      }
      expect(ids(result.current.emails), `seed ${seed}: to the end`).toEqual(
        ids(open.mail),
      );
      unmount();
    }
  }, 60_000);
});
