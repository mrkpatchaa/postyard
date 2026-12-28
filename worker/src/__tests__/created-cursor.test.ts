import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";
import { blocklist } from "../db/blocklist.schema";
import { campaigns } from "../db/campaigns.schema";
import { lists } from "../db/lists.schema";
import { suppressions } from "../db/suppressions.schema";

beforeAll(applyMigrations);
beforeEach(cleanDb);

const SECOND = 1_800_000_000;
// Ids may hold the cursor's own separator.
const IDS = ["a_1", "a_2", "b", "c_", "d"];

const ROUTES: { path: string; seed: (id: string) => Promise<unknown> }[] = [
  {
    path: "/api/suppressions",
    seed: (id) =>
      getDb()
        .insert(suppressions)
        .values({
          id,
          email: `${id}@example.com`,
          reason: "manual",
          createdAt: SECOND,
        }),
  },
  {
    path: "/api/blocklist",
    seed: (id) =>
      getDb()
        .insert(blocklist)
        .values({
          id,
          type: "email",
          value: `${id}@example.com`,
          createdAt: SECOND,
        }),
  },
  {
    path: "/api/lists",
    seed: (id) =>
      getDb().insert(lists).values({
        id,
        name: id,
        fromAddress: "news@example.com",
        createdAt: SECOND,
        updatedAt: SECOND,
      }),
  },
  {
    path: "/api/campaigns",
    seed: (id) =>
      getDb().insert(campaigns).values({
        id,
        name: id,
        subject: id,
        fromAddress: "news@example.com",
        listId: "list",
        status: "draft",
        createdAt: SECOND,
        updatedAt: SECOND,
      }),
  },
];

describe.each(ROUTES)("paging of $path", ({ path, seed }) => {
  it("shows each row of one second exactly once", async () => {
    const { apiKey } = await createTestUser();
    for (const id of IDS) await seed(id);

    const seen: string[] = [];
    let cursor: string | null = null;
    // Bounded, so that a cursor that never ends fails instead of hanging.
    for (let page = 0; page < IDS.length; page++) {
      const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const res = await authFetch(`${path}?limit=2${qs}`, { apiKey });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { id: string }[];
        nextCursor: string | null;
      };
      seen.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;
      if (!cursor) break;
    }

    expect(cursor).toBeNull();
    expect(seen).toEqual([...IDS].reverse());
  });

  it.each([
    "nonsense",
    String(SECOND),
    `${SECOND}_`,
    "_a",
    "-1_a",
    "99999999999999999999_a",
  ])("refuses the cursor %s", async (cursor) => {
    const { apiKey } = await createTestUser();
    const res = await authFetch(
      `${path}?cursor=${encodeURIComponent(cursor)}`,
      { apiKey },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid cursor" });
  });
});
