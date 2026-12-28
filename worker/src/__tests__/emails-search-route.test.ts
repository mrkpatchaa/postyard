import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  createTestPerson,
  createTestEmail,
  createTestSentEmail,
  authFetch,
} from "./helpers";

describe("GET /api/emails/search", () => {
  let apiKey: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey } = await createTestUser());
  });

  it("returns message-level hits matching the query, scoped to allowed inboxes", async () => {
    await createTestPerson({ id: "s1", email: "alice@example.com" });
    await createTestEmail({
      id: "e1",
      personId: "s1",
      subject: "Invoice for March",
      bodyText: "amount due",
    });
    await createTestEmail({
      id: "e2",
      personId: "s1",
      subject: "Lunch plans",
      bodyText: "burritos",
      messageId: "msg-2@example.com",
    });

    const res = await authFetch("/api/emails/search?q=invoice", { apiKey });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      hits: Array<{ subject: string | null }>;
      hasMore: boolean;
      truncated: boolean;
    };
    expect(body.hits.length).toBe(1);
    expect(body.hits[0].subject).toContain("Invoice");
    expect(typeof body.hasMore).toBe("boolean");
    expect(typeof body.truncated).toBe("boolean");
  });

  it("finds sent mail by a text of 60 characters, taken literally", async () => {
    const subject = `Offer 100%_${"for the spring season ".repeat(3)}2026`;
    expect(subject.length).toBeGreaterThanOrEqual(60);
    await createTestSentEmail({ id: "s-1", subject });
    await createTestSentEmail({
      id: "s-2",
      subject: subject.replace("%_", "xy"),
    });
    const res = await authFetch(
      `/api/emails/search?q=${encodeURIComponent(subject.toUpperCase())}`,
      { apiKey },
    );
    expect(res.status).toBe(200);
    const { hits } = (await res.json()) as {
      hits: Array<{ subject: string | null }>;
    };
    expect(hits.map((hit) => hit.subject)).toEqual([subject]);
  });

  it("requires a non-empty q", async () => {
    const res = await authFetch("/api/emails/search?q=", { apiKey });
    expect(res.status).toBe(400);
  });
});
