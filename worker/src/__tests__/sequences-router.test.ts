import { env } from "cloudflare:workers";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import {
  applyMigrations,
  cleanDb,
  createTestUser,
  createTestPerson,
  createTestTemplate,
  authFetch,
  getDb,
} from "./helpers";
import { emailTemplates } from "../db/email-templates.schema";
import { sequences } from "../db/sequences.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { people } from "../db/people.schema";
import { auditEvents } from "../db/audit-events.schema";
import { enrollPersonInSequence } from "../lib/enroll-sequence";
import { eq } from "drizzle-orm";

describe("sequences router", () => {
  let apiKey: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
    ({ apiKey } = await createTestUser());
  });

  async function createSequenceWithTemplates() {
    await createTestTemplate({ slug: "welcome" });
    await createTestTemplate({
      slug: "follow-up",
      name: "Follow Up",
      subject: "Follow up",
      bodyHtml: "<p>Following up</p>",
    });

    const res = await authFetch("/api/sequences", {
      apiKey,
      method: "POST",
      body: JSON.stringify({
        name: "Onboarding",
        steps: [
          { order: 1, templateSlug: "welcome", delayHours: 0 },
          { order: 2, templateSlug: "follow-up", delayHours: 24 },
        ],
      }),
    });
    return res.json();
  }

  describe("POST /api/sequences", () => {
    it("creates a sequence", async () => {
      await createTestTemplate({ slug: "welcome" });
      const res = await authFetch("/api/sequences", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Test Sequence",
          steps: [{ order: 1, templateSlug: "welcome", delayHours: 0 }],
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.name).toBe("Test Sequence");
      expect(data.steps).toHaveLength(1);
    });

    it("rejects sequence with missing template", async () => {
      const res = await authFetch("/api/sequences", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          name: "Bad Sequence",
          steps: [
            { order: 1, templateSlug: "nonexistent-template", delayHours: 0 },
          ],
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/sequences", () => {
    it("lists sequences", async () => {
      await createSequenceWithTemplates();
      const res = await authFetch("/api/sequences", { apiKey });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toHaveLength(1);
      expect(data[0].name).toBe("Onboarding");
    });
  });

  describe("GET /api/sequences/:id", () => {
    it("returns sequence with parsed steps", async () => {
      const seq = await createSequenceWithTemplates();
      const res = await authFetch(`/api/sequences/${seq.id}`, {
        apiKey,
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.steps).toHaveLength(2);
    });

    it("returns 404 for missing sequence", async () => {
      const res = await authFetch("/api/sequences/nonexistent", {
        apiKey,
      });
      expect(res.status).toBe(404);
    });
  });

  describe("PUT /api/sequences/:id", () => {
    it("updates sequence name", async () => {
      const seq = await createSequenceWithTemplates();
      const res = await authFetch(`/api/sequences/${seq.id}`, {
        apiKey,
        method: "PUT",
        body: JSON.stringify({ name: "Updated Name" }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.name).toBe("Updated Name");
    });

    it("validates template slugs on step update", async () => {
      const seq = await createSequenceWithTemplates();
      const res = await authFetch(`/api/sequences/${seq.id}`, {
        apiKey,
        method: "PUT",
        body: JSON.stringify({
          steps: [{ order: 1, templateSlug: "nonexistent", delayHours: 0 }],
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("DELETE /api/sequences/:id", () => {
    it("deletes a sequence with no active enrollments", async () => {
      const seq = await createSequenceWithTemplates();
      const res = await authFetch(`/api/sequences/${seq.id}`, {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
    });

    it("rejects deletion with active enrollments", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      // Enroll person
      await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });

      const res = await authFetch(`/api/sequences/${seq.id}`, {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/sequences/:id/enroll", () => {
    it("canonicalizes a mixed-case sending inbox before storing the enrollment", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "mixed-case-person", email: "a@test.com" });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "mixed-case-person",
          fromAddress: "Hello@Example.com",
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.enrollment.fromAddress).toBe("hello@example.com");

      const rows = await getDb()
        .select()
        .from(sequenceEnrollments)
        .where(eq(sequenceEnrollments.id, data.enrollment.id));
      expect(rows[0].fromAddress).toBe("hello@example.com");
    });

    it("enrolls a person and creates scheduled emails", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
          variables: { customVar: "value" },
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.enrollment.status).toBe("active");
      expect(data.scheduledEmails).toHaveLength(2);
      expect(data.scheduledEmails[0].status).toBe("queued");
    });

    it("rejects enrollment for nonexistent person", async () => {
      const seq = await createSequenceWithTemplates();
      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "nonexistent",
          fromAddress: "me@postyard.test",
        }),
      });
      expect(res.status).toBe(404);
    });

    it("rejects duplicate enrollment for same person", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("supports skipSteps", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
          skipSteps: [2],
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.scheduledEmails).toHaveLength(1);
      expect(data.scheduledEmails[0].stepOrder).toBe(1);
    });

    it("rejects if all steps skipped", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
          skipSteps: [1, 2],
        }),
      });
      expect(res.status).toBe(400);
    });

    it("enrolls by personEmail with existing person", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personEmail: "a@test.com",
          fromAddress: "me@postyard.test",
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.enrollment.personId).toBe("s1");
    });

    it("enrolls by personEmail and creates person if not found", async () => {
      const seq = await createSequenceWithTemplates();

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personEmail: "new-person@test.com",
          fromAddress: "me@postyard.test",
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.enrollment.personId).toBeTruthy();

      // Verify person was created in DB
      const db = getDb();
      const { people } = await import("../db/people.schema");
      const { eq } = await import("drizzle-orm");
      const rows = await db
        .select()
        .from(people)
        .where(eq(people.email, "new-person@test.com"));
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(data.enrollment.personId);
    });

    it("rejects when neither personId nor personEmail provided", async () => {
      const seq = await createSequenceWithTemplates();
      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({ fromAddress: "me@postyard.test" }),
      });
      expect(res.status).toBe(400);
    });

    it("supports delayOverrides", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
          delayOverrides: { "2": 48 },
        }),
      });
      expect(res.status).toBe(201);
      const data = await res.json();
      // Step 2 should have ~48 hours delay from step 1
      // Step 1 is scheduled at `now`, step 2 at `snapToNextHour(now) + 48*3600`
      // so the diff can be up to 3600s more than 48h depending on snap
      const step2 = data.scheduledEmails.find((e: any) => e.stepOrder === 2);
      const step1 = data.scheduledEmails.find((e: any) => e.stepOrder === 1);
      const diff = step2.scheduledAt - step1.scheduledAt;
      expect(diff).toBeGreaterThanOrEqual(48 * 3600);
      expect(diff).toBeLessThanOrEqual(48 * 3600 + 3600);
    });

    // Called directly: over HTTP the test runs the calls one after the other.
    it.each([
      { who: "a known person", known: true },
      { who: "an address no person has yet", known: false },
    ])("enrolls $who once when four calls arrive together", async (c) => {
      const seq = (await createSequenceWithTemplates()) as { id: string };
      if (c.known) await createTestPerson({ id: "s1", email: "bob@x.test" });
      const db = getDb();

      const settled = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          enrollPersonInSequence({
            db,
            env: env as unknown as CloudflareBindings,
            sequenceId: seq.id,
            input: {
              ...(c.known ? { personId: "s1" } : { personEmail: "bob@x.test" }),
              fromAddress: "me@postyard.test",
              variables: {},
              skipSteps: [],
              delayOverrides: {},
            },
            allowed: { isAdmin: true },
            enrolledBy: "u1",
          }),
        ),
      );
      const outcomes = settled.map((s) =>
        s.status === "rejected"
          ? `threw: ${s.reason}`
          : "code" in s.value
            ? s.value.code
            : "ok",
      );
      expect(outcomes.sort()).toEqual([
        "ALREADY_ENROLLED",
        "ALREADY_ENROLLED",
        "ALREADY_ENROLLED",
        "ok",
      ]);

      expect(await db.select().from(people)).toHaveLength(1);
      const enrollments = await db.select().from(sequenceEnrollments);
      expect(enrollments.map((e) => e.status)).toEqual(["active"]);
      const emails = await db.select().from(sequenceEmails);
      expect(emails.map((e) => e.enrollmentId)).toEqual([
        enrollments[0].id,
        enrollments[0].id,
      ]);
    });

    it.each([
      { stored: "bob@x.test", typed: "Bob@X.test" },
      { stored: "Ann@X.test", typed: "ann@x.test" },
    ])("matches $typed to the person $stored", async ({ stored, typed }) => {
      const seq = (await createSequenceWithTemplates()) as { id: string };
      await createTestPerson({ id: "s1", email: stored });
      const enroll = (who: object) =>
        authFetch(`/api/sequences/${seq.id}/enroll`, {
          apiKey,
          method: "POST",
          body: JSON.stringify({ ...who, fromAddress: "me@postyard.test" }),
        });

      expect((await enroll({ personId: "s1" })).status).toBe(201);
      expect((await enroll({ personEmail: typed })).status).toBe(400);
      const rows = await getDb().select({ email: people.email }).from(people);
      expect(rows).toEqual([{ email: stored }]);
    });

    it("creates no person when all steps are skipped", async () => {
      const seq = (await createSequenceWithTemplates()) as { id: string };
      const res = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personEmail: "new-person@test.com",
          fromAddress: "me@postyard.test",
          skipSteps: [1, 2],
        }),
      });
      expect(res.status).toBe(400);
      expect(await getDb().select().from(people)).toEqual([]);
    });

    it("refuses a person whose double, stored with capitals, is still enrolled", async () => {
      const seq = (await createSequenceWithTemplates()) as { id: string };
      await createTestPerson({ id: "double", email: "Bob@X.test" });
      await createTestPerson({ id: "s1", email: "bob@x.test" });
      const db = getDb();
      await db.insert(sequenceEnrollments).values({
        id: "enrolled-double",
        sequenceId: seq.id,
        personId: "double",
        fromAddress: "me@postyard.test",
        enrolledAt: 1,
      });
      const enroll = () =>
        authFetch(`/api/sequences/${seq.id}/enroll`, {
          apiKey,
          method: "POST",
          body: JSON.stringify({
            personEmail: "BOB@x.test",
            fromAddress: "me@postyard.test",
          }),
        });

      expect((await enroll()).status).toBe(400);
      expect(await db.select().from(sequenceEmails)).toEqual([]);
      const events = await db.select().from(auditEvents);
      expect(events.map((e) => e.action)).not.toContain("sequence.enrolled");

      // Once that enrollment is over, the lowercase contact is enrolled.
      await db.update(sequenceEnrollments).set({ status: "completed" });
      const again = await enroll();
      expect(again.status).toBe(201);
      const { enrollment } = (await again.json()) as {
        enrollment: { personId: string };
      };
      expect(enrollment.personId).toBe("s1");
    });

    // 30 rows of 9 columns: as separate parameters they exceed D1's limit of 100.
    it("stores every email of a 30-step sequence as returned", async () => {
      for (let i = 1; i <= 30; i++) {
        await createTestTemplate({ slug: `step-${i}` });
      }
      await getDb()
        .insert(sequences)
        .values({
          id: "long",
          name: "Long",
          steps: JSON.stringify(
            Array.from({ length: 30 }, (_, i) => ({
              order: i + 1,
              templateSlug: `step-${i + 1}`,
              delayHours: i,
            })),
          ),
          createdAt: 1,
          updatedAt: 1,
        });
      const res = await authFetch("/api/sequences/long/enroll", {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personEmail: "bob@x.test",
          fromAddress: "me@postyard.test",
        }),
      });
      expect(res.status).toBe(201);
      const { scheduledEmails } = (await res.json()) as {
        scheduledEmails: unknown[];
      };
      expect(scheduledEmails).toHaveLength(30);
      const stored = await getDb()
        .select()
        .from(sequenceEmails)
        .orderBy(sequenceEmails.stepOrder);
      expect(stored).toEqual(
        (scheduledEmails as { templateSlug: string; status: string }[]).map(
          (email) => ({
            ...email,
            templateId: `tmpl-${email.templateSlug}`,
            queuedAt: email.status === "queued" ? expect.any(Number) : null,
          }),
        ),
      );
    });
  });

  describe("GET /api/sequences/people/:personId/enrollment", () => {
    it("returns null when no active enrollment", async () => {
      await createTestPerson({ id: "s1", email: "a@test.com" });
      const res = await authFetch("/api/sequences/people/s1/enrollment", {
        apiKey,
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.enrollment).toBeNull();
      expect(data.scheduledEmails).toEqual([]);
    });

    it("returns active enrollment with scheduled emails", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });

      const res = await authFetch("/api/sequences/people/s1/enrollment", {
        apiKey,
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.enrollment).not.toBeNull();
      expect(data.sequenceName).toBe("Onboarding");
      expect(data.scheduledEmails).toHaveLength(2);
    });
  });

  describe("DELETE /api/sequences/enrollments/:enrollmentId", () => {
    it("cancels an active enrollment", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const enrollRes = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });
      const enrollData = await enrollRes.json();

      const res = await authFetch(
        `/api/sequences/enrollments/${enrollData.enrollment.id}`,
        { apiKey, method: "DELETE" },
      );
      expect(res.status).toBe(200);

      // Verify emails were cancelled
      const db = getDb();
      const emailRows = await db
        .select()
        .from(sequenceEmails)
        .where(eq(sequenceEmails.enrollmentId, enrollData.enrollment.id));
      for (const row of emailRows) {
        expect(row.status).toBe("cancelled");
      }
    });

    it("returns 404 for nonexistent enrollment", async () => {
      const res = await authFetch("/api/sequences/enrollments/nonexistent", {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(404);
    });

    it("rejects cancellation of non-active enrollment", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com" });

      const enrollRes = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });
      const enrollData = await enrollRes.json();

      // Cancel once
      await authFetch(
        `/api/sequences/enrollments/${enrollData.enrollment.id}`,
        { apiKey, method: "DELETE" },
      );

      // Try cancelling again
      const res = await authFetch(
        `/api/sequences/enrollments/${enrollData.enrollment.id}`,
        { apiKey, method: "DELETE" },
      );
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/sequences/:id/enrollments", () => {
    it("lists enrollments with person info and step counts", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com", name: "Alice" });

      await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });

      const res = await authFetch(`/api/sequences/${seq.id}/enrollments`, {
        apiKey,
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toHaveLength(1);
      expect(data[0].personEmail).toBe("a@test.com");
      expect(data[0].personName).toBe("Alice");
      expect(data[0].totalSteps).toBe(2);
      expect(data[0].sentSteps).toBe(0);
    });

    it("counts 'suppressed' rows toward sentSteps (terminal state)", async () => {
      const seq = await createSequenceWithTemplates();
      await createTestPerson({ id: "s1", email: "a@test.com", name: "Alice" });

      const enrollRes = await authFetch(`/api/sequences/${seq.id}/enroll`, {
        apiKey,
        method: "POST",
        body: JSON.stringify({
          personId: "s1",
          fromAddress: "me@postyard.test",
        }),
      });
      const enrollData = await enrollRes.json();

      // Manually mark one of the scheduled emails as suppressed (simulating
      // what processSequenceEmail would do when the recipient is on the list).
      const db = getDb();
      const rows = await db
        .select()
        .from(sequenceEmails)
        .where(eq(sequenceEmails.enrollmentId, enrollData.enrollment.id));
      // Pick the first step deterministically by stepOrder.
      const first = rows.sort((a, b) => a.stepOrder - b.stepOrder)[0];
      await db
        .update(sequenceEmails)
        .set({ status: "suppressed" })
        .where(eq(sequenceEmails.id, first.id));

      const res = await authFetch(`/api/sequences/${seq.id}/enrollments`, {
        apiKey,
      });
      const data = await res.json();
      expect(data[0].totalSteps).toBe(2);
      expect(data[0].sentSteps).toBe(1);
    });
  });

  const MINE = "mine@x.com";
  const OTHER = "other@x.com";
  /** A member of one inbox, next to a shared and a hidden template. */
  async function seedMember(): Promise<string> {
    const { apiKey } = await createTestUser({
      id: "u-one-inbox",
      role: "member",
      email: "one-inbox@x.com",
    });
    await getDb().insert(inboxPermissions).values({
      userId: "u-one-inbox",
      email: MINE,
      createdAt: 1,
      createdBy: null,
    });
    await createTestTemplate({ slug: "shared" });
    await createTestTemplate({ slug: "theirs", fromAddress: OTHER });
    return apiKey;
  }
  async function createSequence(key: string, name: string, slug: string) {
    const res = await authFetch("/api/sequences", {
      apiKey: key,
      method: "POST",
      body: JSON.stringify({
        name,
        steps: [{ order: 1, templateSlug: slug, delayHours: 0 }],
      }),
    });
    return ((await res.json()) as { id: string }).id;
  }

  describe("as a member", () => {
    it("sees and uses the sequences of usable templates, and changes none", async () => {
      const db = getDb();
      const member = (
        await createTestUser({
          id: "u-member",
          role: "member",
          email: "member@x.com",
        })
      ).apiKey;
      await db.insert(inboxPermissions).values({
        userId: "u-member",
        email: MINE,
        createdAt: 1,
        createdBy: null,
      });
      await createTestTemplate({ slug: "shared" });
      await createTestTemplate({ slug: "theirs", fromAddress: OTHER });
      const step = (order: number, templateSlug: string) => ({
        order,
        templateSlug,
        delayHours: 0,
      });
      const sequence = (id: string, steps: unknown[]) => ({
        id,
        name: id,
        steps: JSON.stringify(steps),
        createdAt: 1,
        updatedAt: 1,
      });
      await db
        .insert(sequences)
        .values([
          sequence("seq-shared", [step(1, "shared")]),
          sequence("seq-theirs", [step(1, "shared"), step(2, "theirs")]),
        ]);
      const before = await db.select().from(sequences);
      const enrollment = (id: string, fromAddress: string) => ({
        id,
        sequenceId: "seq-shared",
        personId: id,
        fromAddress,
        status: "active",
        variables: "{}",
        enrolledAt: 1,
      });
      await createTestPerson({ id: "p-mine", email: "a@test.com" });
      await createTestPerson({ id: "p-other", email: "b@test.com" });
      await db
        .insert(sequenceEnrollments)
        .values([enrollment("p-mine", MINE), enrollment("p-other", OTHER)]);

      const call = (method: string, path: string, body?: unknown) =>
        authFetch(`/api/sequences${path}`, {
          apiKey: member,
          method,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });

      const changes = [
        await call("POST", "", { name: "New", steps: [step(1, "shared")] }),
        await call("PUT", "/seq-shared", { name: "Changed" }),
        await call("DELETE", "/seq-theirs"),
      ];
      expect(changes.map((res) => res.status)).toEqual([403, 403, 403]);
      expect(await db.select().from(sequences)).toEqual(before);

      const listed = (await (await call("GET", "")).json()) as any[];
      expect(listed.map((row) => row.id)).toEqual(["seq-shared"]);
      expect((await call("GET", "/seq-shared")).status).toBe(200);
      expect((await call("GET", "/seq-theirs")).status).toBe(404);
      const enrolled = await call("POST", "/seq-shared/enroll", {
        personEmail: "new@test.com",
        fromAddress: MINE,
      });
      expect(enrolled.status).toBe(201);

      expect((await call("DELETE", "/enrollments/p-other")).status).toBe(404);
      expect((await call("DELETE", "/enrollments/p-mine")).status).toBe(200);
      const status = async (id: string) =>
        (
          await db
            .select({ status: sequenceEnrollments.status })
            .from(sequenceEnrollments)
            .where(eq(sequenceEnrollments.id, id))
        )[0].status;
      expect(await status("p-other")).toBe("active");
      expect(await status("p-mine")).toBe("cancelled");
    });

    it("keeps a hidden sequence hidden in the enrollments, which can still be cancelled", async () => {
      const db = getDb();
      const member = await seedMember();
      const admin = (
        await createTestUser({ id: "u-boss", email: "boss@x.com" })
      ).apiKey;
      const hidden = await createSequence(admin, "Win back", "theirs");
      // Edited since: the person's own steps are still on the hidden template.
      const edited = await createSequence(admin, "Renewal", "theirs");
      const visible = await createSequence(admin, "Welcome", "shared");
      const enroll = async (sequenceId: string, personEmail: string) => {
        const res = await authFetch(`/api/sequences/${sequenceId}/enroll`, {
          apiKey: admin,
          method: "POST",
          body: JSON.stringify({
            personEmail,
            fromAddress: MINE,
            variables: { offer: "secret" },
          }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as any).enrollment;
      };
      const cases = [
        await enroll(hidden, "a@test.com"),
        await enroll(edited, "b@test.com"),
      ];
      const open = await enroll(visible, "c@test.com");
      await authFetch(`/api/sequences/${edited}`, {
        apiKey: admin,
        method: "PUT",
        body: JSON.stringify({
          steps: [{ order: 1, templateSlug: "shared", delayHours: 0 }],
        }),
      });
      const ask = (path: string, method = "GET") =>
        authFetch(`/api/sequences${path}`, { apiKey: member, method });

      for (const enrollment of cases) {
        const res = await ask(`/people/${enrollment.personId}/enrollment`);
        expect(await res.json()).toEqual({
          enrollment: { ...enrollment, variables: {} },
          scheduledEmails: [],
          sequenceName: null,
        });
      }
      const shown = (await (
        await ask(`/people/${open.personId}/enrollment`)
      ).json()) as any;
      expect(shown.sequenceName).toBe("Welcome");
      expect(shown.scheduledEmails).toHaveLength(1);

      expect((await ask(`/${hidden}/enrollments`)).status).toBe(404);
      expect((await ask(`/missing/enrollments`)).status).toBe(404);
      const listed = await ask(`/${visible}/enrollments`);
      expect(await listed.json()).toMatchObject([
        { variables: { offer: "secret" }, totalSteps: 1 },
      ]);
      // The edited sequence is open now, that enrollment's steps are not.
      const later = await enroll(edited, "d@test.com");
      const mixed = await ask(`/${edited}/enrollments`);
      expect(
        ((await mixed.json()) as any[]).sort((a, b) =>
          a.personEmail.localeCompare(b.personEmail),
        ),
      ).toEqual([
        {
          ...cases[1],
          variables: {},
          personEmail: "b@test.com",
          personName: null,
          totalSteps: 0,
          sentSteps: 0,
          unconfirmedSteps: 0,
        },
        {
          ...later,
          personEmail: "d@test.com",
          personName: null,
          totalSteps: 1,
          sentSteps: 0,
          unconfirmedSteps: 0,
        },
      ]);

      expect((await ask(`/enrollments/${cases[0].id}`, "DELETE")).status).toBe(
        200,
      );
    });

    it("enrolls in no sequence with a deleted template, and returns no internal column", async () => {
      const db = getDb();
      const member = await seedMember();
      const sequenceId = await createSequence(apiKey, "Welcome", "shared");
      const enroll = (personEmail: string, key = member) =>
        authFetch(`/api/sequences/${sequenceId}/enroll`, {
          apiKey: key,
          method: "POST",
          body: JSON.stringify({ personEmail, fromAddress: MINE }),
        });

      const first = await enroll("a@test.com");
      expect(first.status).toBe(201);
      const created = (await first.json()) as any;
      const read = await authFetch(
        `/api/sequences/people/${created.enrollment.personId}/enrollment`,
        { apiKey: member },
      );
      const list = await authFetch(`/api/sequences/${sequenceId}/enrollments`, {
        apiKey: member,
      });
      for (const body of [created, await read.json(), await list.json()]) {
        expect(JSON.stringify(body)).not.toMatch(/enrolledBy|templateId/);
      }

      await db.delete(emailTemplates).where(eq(emailTemplates.slug, "shared"));
      // Only an admin still sees the sequence, and what is wrong with it.
      expect((await enroll("b@test.com")).status).toBe(404);
      const refused = await enroll("b@test.com", apiKey);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: 'Template "shared" not found',
      });
      expect(await db.select().from(sequenceEnrollments)).toHaveLength(1);

      const ask = (path: string, key: string) =>
        authFetch(`/api/sequences${path}`, { apiKey: key });
      expect(await (await ask("", member)).json()).toEqual([]);
      expect(await (await ask("", apiKey)).json()).toHaveLength(1);
      const hidden = await ask(
        `/people/${created.enrollment.personId}/enrollment`,
        member,
      );
      expect(await hidden.json()).toMatchObject({
        enrollment: { variables: {} },
        sequenceName: null,
        scheduledEmails: [],
      });
    });
  });

  it.each(["{}", "[null]", '[{"order":1}]', "not json"])(
    "treats a sequence with the stored steps %s as missing",
    async (steps) => {
      const db = getDb();
      await db
        .insert(sequences)
        .values({ id: "bad", name: "Bad", steps, createdAt: 1, updatedAt: 1 });
      const member = await seedMember();
      for (const key of [apiKey, member]) {
        const ask = (path: string, method = "GET", body?: unknown) =>
          authFetch(`/api/sequences${path}`, {
            apiKey: key,
            method,
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
        expect(await (await ask("")).json()).toEqual([]);
        expect((await ask("/bad")).status).toBe(404);
        expect((await ask("/bad/enrollments")).status).toBe(404);
        const enrolled = await ask("/bad/enroll", "POST", {
          personEmail: "a@test.com",
          fromAddress: MINE,
        });
        expect(enrolled.status).toBe(404);
      }
      const renamed = await authFetch("/api/sequences/bad", {
        apiKey,
        method: "PUT",
        body: JSON.stringify({ name: "Better" }),
      });
      expect(renamed.status).toBe(404);
    },
  );
});
