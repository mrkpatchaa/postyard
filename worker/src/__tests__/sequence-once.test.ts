import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { eq, sql } from "drizzle-orm";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestPerson,
  createTestTemplate,
  createTestUser,
  getDb,
} from "./helpers";
import { auditEvents } from "../db/audit-events.schema";
import { emails } from "../db/emails.schema";
import { outboxEmails } from "../db/outbox-emails.schema";
import { senderIdentities } from "../db/sender-identities.schema";
import { sentEmails } from "../db/sent-emails.schema";
import { sequenceEmails } from "../db/sequence-emails.schema";
import { sequenceEnrollments } from "../db/sequence-enrollments.schema";
import { sequences } from "../db/sequences.schema";
import {
  cancelSequencesForPerson,
  stopSequencesAnsweredBy,
} from "../lib/cancel-sequence";
import type {
  EmailSender,
  SendEmailParams,
  SendEmailResult,
} from "../lib/email-sender";
import { enrollPersonInSequence } from "../lib/enroll-sequence";
import { threadKeyOf } from "../lib/messages/thread-key";
import {
  attemptOutboxRow,
  drainHeldOutbox,
  processOutbox,
} from "../lib/outbox";
import { handleQueueBatch } from "../lib/queue-router";
import { SENDING_PAUSED_MESSAGE } from "../lib/sending-controls";
import {
  recordOlderRetries,
  settleOlderSteps,
} from "../lib/sequence-older-steps";
import {
  handleScheduled,
  processSequenceEmail,
} from "../lib/sequence-processor";

const INBOX = "me@postyard.test";
const now = () => Math.floor(Date.now() / 1000);
const testEnv = env as unknown as CloudflareBindings;

/** Accepts every message, after `before`; keeps the delivery keys. */
function fakeSender(
  before: (n: number) => Promise<SendEmailResult | undefined> = async () =>
    undefined,
) {
  const keys: (string | undefined)[] = [];
  const sender: EmailSender = {
    provider: "resend",
    maxAttachmentBytes: () => 25_000_000,
    maxMessageBytes: () => 25_000_000,
    async send(params: SendEmailParams) {
      keys.push(params.idempotencyKey);
      const answer = await before(keys.length);
      return answer ?? { id: `provider-${keys.length}`, error: null };
    },
  };
  return { sender, keys };
}

/** Refuses every message. */
const refusing = (message: string, paused = false, transient = true) =>
  fakeSender(async () => ({ id: null, error: { message, transient, paused } }))
    .sender;

/** An active enrollment of p1 with one step in the queue. */
async function seedStep() {
  const db = getDb();
  await db.insert(sequences).values({
    id: "seq",
    name: "Welcome",
    steps: '[{"order":1,"templateSlug":"welcome","delayHours":0}]',
    createdAt: 1,
    updatedAt: 1,
  });
  await db.insert(sequenceEnrollments).values({
    id: "enr",
    sequenceId: "seq",
    personId: "p1",
    status: "active",
    variables: "{}",
    fromAddress: INBOX,
    enrolledAt: now() - 60,
  });
  await db.insert(sequenceEmails).values({
    id: "step",
    enrollmentId: "enr",
    stepOrder: 1,
    templateSlug: "welcome",
    scheduledAt: now() - 60,
    status: "queued",
  });
}

const deliver = (sender: EmailSender) =>
  processSequenceEmail(getDb() as never, sender, testEnv, "step");
const step = async () => (await getDb().select().from(sequenceEmails))[0];
const enrollment = async () =>
  (await getDb().select().from(sequenceEnrollments))[0];

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDb();
  await createTestUser();
  await createTestTemplate({ slug: "welcome", subject: "Welcome" });
});

describe("a sequence step goes out once", () => {
  beforeEach(async () => {
    await createTestPerson({ id: "p1", email: "bob@x.test" });
    await seedStep();
  });

  it("when two consumers have it at the same time", async () => {
    // The second delivery runs in the middle of the first one's send.
    const { sender, keys } = fakeSender(async (n) => {
      if (n > 1) return undefined;
      await deliver(sender);
      return { id: null, error: { message: "quota", transient: true } };
    });
    await deliver(sender);
    await Promise.all([deliver(sender), deliver(sender)]);
    expect(keys).toHaveLength(1);

    // The hourly retry has the same delivery key.
    const [{ id }] = await getDb().select().from(outboxEmails);
    await attemptOutboxRow(getDb(), testEnv, sender, id);
    expect(keys).toEqual([
      "saasmail-outbox-seq-step:0",
      "saasmail-outbox-seq-step:0",
    ]);
    expect(await getDb().select().from(sentEmails)).toHaveLength(1);
    expect((await step()).status).toBe("sent");
    expect((await enrollment()).status).toBe("completed");
  });

  it("when recording it fails after the provider accepted it", async () => {
    const db = getDb();
    const { sender, keys } = fakeSender(async () => {
      await db.run(sql`CREATE TRIGGER no_sent BEFORE INSERT ON sent_emails
        BEGIN SELECT RAISE(ABORT, 'no'); END`);
      return undefined;
    });
    try {
      await deliver(sender).catch(() => {});
      await deliver(sender).catch(() => {});
    } finally {
      await db.run(sql`DROP TRIGGER no_sent`);
    }
    await deliver(sender);
    // The hourly run records it.
    await db.update(outboxEmails).set({ updatedAt: now() - 3600 });
    await processOutbox(testEnv);

    expect(keys).toHaveLength(1);
    expect(await db.select().from(sentEmails)).toMatchObject([
      { status: "sent", resendId: "provider-1", sequenceEnrollmentId: "enr" },
    ]);
    expect((await step()).status).toBe("sent");
    expect((await enrollment()).status).toBe("completed");
    expect(await db.select().from(outboxEmails)).toEqual([]);
  });

  it.each([
    ["the first try", async () => {}, (sender: EmailSender) => deliver(sender)],
    [
      "a retry",
      () => deliver(refusing("quota")),
      async (sender: EmailSender) => {
        const [{ id }] = await getDb().select().from(outboxEmails);
        await attemptOutboxRow(getDb(), testEnv, sender, id);
      },
    ],
    [
      "the send after a pause",
      () => deliver(refusing(SENDING_PAUSED_MESSAGE, true)),
      async (sender: EmailSender) => {
        await drainHeldOutbox(testEnv, sender);
      },
    ],
  ])(
    "and not at all when the person answers while %s is prepared",
    async (_, before, send) => {
      const db = getDb();
      await before();
      const { sender, keys } = fakeSender();
      // The answer is stored right after the send has claimed the row.
      await db.run(sql`CREATE TRIGGER answer AFTER UPDATE OF attempts ON outbox_emails
        BEGIN UPDATE sequence_enrollments SET status = 'cancelled'; END`);
      try {
        await send(sender);
      } finally {
        await db.run(sql`DROP TRIGGER answer`);
      }

      expect(keys).toEqual([]);
      expect((await step()).status).toBe("cancelled");
      expect((await db.select().from(outboxEmails))[0]).toMatchObject({
        status: "failed",
        lastError: expect.stringContaining("cancelled"),
      });
      for (const sent of await db.select().from(sentEmails)) {
        expect(sent.status).toBe("failed");
      }
    },
  );

  it.each(["completed", "cancelled"])(
    "and is not retried by hand once the enrollment is %s",
    async (status) => {
      const db = getDb();
      const { apiKey } = await createTestUser({
        id: "admin",
        email: "a@x.test",
      });
      // The last step fails for good, which completes the enrollment.
      await deliver(refusing("no such mailbox", false, false));
      expect((await enrollment()).status).toBe("completed");
      await db.update(sequenceEnrollments).set({ status });

      const [{ id }] = await db.select().from(outboxEmails);
      const res = await authFetch(`/api/outbox/${id}/retry`, {
        apiKey,
        method: "POST",
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: expect.stringContaining(status),
      });
      expect((await db.select().from(outboxEmails))[0].status).toBe("failed");
      expect((await step()).status).toBe("failed");
    },
  );

  it("and not at all when the person answered while it waited for a retry", async () => {
    const db = getDb();
    const { sender, keys } = fakeSender(async () => ({
      id: null,
      error: { message: "quota", transient: true },
    }));
    await deliver(sender);
    await cancelSequencesForPerson(db, "p1");
    await db.update(outboxEmails).set({ nextRetryAt: now() - 1 });
    const [{ id }] = await db.select().from(outboxEmails);
    expect(await attemptOutboxRow(db, testEnv, sender, id)).toBeNull();
    await processOutbox(testEnv);

    expect(keys).toHaveLength(1);
    expect((await step()).status).toBe("cancelled");
    expect((await enrollment()).status).toBe("cancelled");
    expect((await db.select().from(sentEmails))[0].status).toBe("failed");
    expect((await db.select().from(outboxEmails))[0].status).toBe("failed");
  });
});

describe("a retry that is accepted under another Message-ID", () => {
  /** Cloudflare gives every message an id of its own. */
  const accepting = () =>
    fakeSender(async () => ({
      id: "provider",
      deliveredMessageId: "<delivered@cf.test>",
      error: null,
    })).sender;
  const retry = async () => {
    const [{ id }] = await getDb().select().from(outboxEmails);
    // Another unsubscribe address, so this body is not the first one's.
    const later = {
      ...testEnv,
      BASE_URL: "https://later.test",
    } as unknown as CloudflareBindings;
    await attemptOutboxRow(getDb(), later, accepting(), id);
  };

  beforeEach(async () => {
    await createTestPerson({ id: "p1", email: "bob@x.test" });
    await getDb().insert(senderIdentities).values({
      email: INBOX,
      threadingMode: "headers",
      createdAt: 1,
      updatedAt: 1,
    });
    await seedStep();
  });

  it.each([
    [
      "at once",
      async () => {
        await deliver(refusing("quota"));
        await retry();
      },
    ],
    [
      "by the hourly run",
      async () => {
        const db = getDb();
        await deliver(refusing("quota"));
        await db.run(sql`CREATE TRIGGER no_sent BEFORE UPDATE ON sent_emails
          BEGIN SELECT RAISE(ABORT, 'no'); END`);
        try {
          await retry();
        } finally {
          await db.run(sql`DROP TRIGGER no_sent`);
        }
        await db.update(outboxEmails).set({ updatedAt: now() - 3600 });
        await processOutbox(testEnv);
      },
    ],
    [
      "for a step an older version tried first",
      async () => {
        await getDb().insert(outboxEmails).values({
          id: "older",
          sentEmailId: "older-sent",
          sequenceEmailId: "step",
          fromAddress: INBOX,
          toAddress: "bob@x.test",
          subject: "Welcome",
          bodyHtml: "<p>Hi</p>",
          headers: '{"Message-ID":"<submitted@x.test>"}',
          nextRetryAt: 1,
          createdAt: 1,
          updatedAt: 1,
        });
        await deliver(refusing("never called"));
        await retry();
      },
    ],
  ])("is recorded with its own body and thread %s", async (_, run) => {
    await run();
    const db = getDb();
    const [sent] = await db.select().from(sentEmails);
    expect(sent).toMatchObject({
      status: "sent",
      messageId: "<delivered@cf.test>",
      threadKey: await threadKeyOf("<delivered@cf.test>"),
      bodyHtml: expect.stringContaining("https://later.test/unsubscribe"),
    });
    expect(await db.select().from(outboxEmails)).toEqual([]);
  });
});

describe("a step an older version left in the queue", () => {
  const pushed: string[] = [];
  const queueEnv = {
    ...(env as object),
    EMAIL_QUEUE: {
      sendBatch: async (batch: { body: { sequenceEmailId: string } }[]) => {
        pushed.push(...batch.map(({ body }) => body.sequenceEmailId));
      },
    },
  } as unknown as CloudflareBindings;

  const hourly = async () => {
    await handleScheduled(queueEnv);
    await processOutbox(testEnv);
    await settleOlderSteps(getDb());
  };

  beforeEach(async () => {
    pushed.length = 0;
    await createTestPerson({ id: "p1", email: "bob@x.test" });
    await seedStep();
    await getDb()
      .update(sequenceEmails)
      .set({ scheduledAt: now() - 2 * 3600 });
  });

  it("is not sent by itself, and says that nobody knows whether it went out", async () => {
    await hourly();
    expect(pushed).toEqual([]);
    expect((await step()).status).toBe("unconfirmed");
    expect((await enrollment()).status).toBe("completed");
    const events = async () =>
      (await getDb().select().from(auditEvents)).map((e) => [
        e.action,
        e.summary,
      ]);
    const recorded = [
      [
        "sequence.step_unconfirmed",
        expect.stringContaining("not certain whether this was sent"),
      ],
    ];
    expect(await events()).toEqual(recorded);
    await hourly();
    expect(await events()).toEqual(recorded);
  });

  it("does not go out when the queue delivers it a second time", async () => {
    let sent = 0;
    const EMAIL = {
      send: async () => ({ messageId: `accepted-${++sent}@postyard.test` }),
    };
    const body = { sequenceEmailId: "step" };
    const message = { body, attempts: 2, ack() {}, retry() {} };
    await handleQueueBatch(
      { messages: [message] } as never,
      { ...(env as object), RESEND_API_KEY: undefined, EMAIL } as never,
    );
    expect(sent).toBe(0);
    expect((await step()).status).toBe("unconfirmed");
  });

  it("is recorded by the hourly run when its retry has a Sent row", async () => {
    const db = getDb();
    await deliver(refusing("quota"));
    await db.update(sentEmails).set({ status: "sent" });
    await hourly();
    expect((await step()).status).toBe("sent");
    expect((await enrollment()).status).toBe("completed");
    expect(await db.select().from(outboxEmails)).toEqual([]);
  });

  it("is not sent again by a retry once its message was accepted", async () => {
    const db = getDb();
    const { apiKey } = await createTestUser({ id: "admin", email: "a@x.test" });
    await deliver(refusing("quota"));
    await db.update(sentEmails).set({ status: "sent" });
    await db.update(outboxEmails).set({ nextRetryAt: 1 });
    const [row] = await db.select().from(outboxEmails);

    const res = await authFetch(`/api/outbox/${row.id}/retry`, {
      apiKey,
      method: "POST",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("already accepted"),
    });
    const { sender, keys } = fakeSender();
    expect(await attemptOutboxRow(db, testEnv, sender, row.id)).toBeNull();
    expect(keys).toEqual([]);
    expect(await db.select().from(outboxEmails)).toEqual([row]);
  });

  it.each(["pending", "failed"])(
    "is not cancelled once its message was accepted, but recorded (%s)",
    async (status) => {
      const db = getDb();
      const { apiKey } = await createTestUser({
        id: "admin",
        email: "a@x.test",
      });
      await deliver(refusing("quota"));
      await db.update(sentEmails).set({ status: "sent" });
      await db.update(outboxEmails).set({ status, nextRetryAt: 1 });
      const [row] = await db.select().from(outboxEmails);

      const res = await authFetch(`/api/outbox/${row.id}`, {
        apiKey,
        method: "DELETE",
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining("already accepted"),
      });
      expect(await db.select().from(outboxEmails)).toEqual([row]);
      expect(await db.select().from(sentEmails)).toMatchObject([
        { status: "sent" },
      ]);

      await recordOlderRetries(db);
      expect((await step()).status).toBe("sent");
      expect(await db.select().from(outboxEmails)).toEqual([]);
    },
  );

  it.each([
    ["hourly run", () => hourly()],
    ["message", () => deliver(refusing("never called"))],
  ])("is recorded by the next %s when it has a Sent row", async (_, run) => {
    const db = getDb();
    await db.insert(sentEmails).values({
      id: "older-sent",
      personId: "p1",
      fromAddress: INBOX,
      toAddress: "bob@x.test",
      subject: "Welcome",
      status: "sent",
      sequenceId: "seq",
      sequenceEnrollmentId: "enr",
      sentAt: now() - 3600,
      createdAt: now() - 3600,
    });
    await run();
    expect(pushed).toEqual([]);
    expect(await step()).toMatchObject({
      status: "sent",
      sentEmailId: "older-sent",
    });
    expect((await enrollment()).status).toBe("completed");
    expect(await db.select().from(outboxEmails)).toEqual([]);
    expect(await db.select().from(sentEmails)).toHaveLength(1);
  });
});

describe("an answer ends the enrollment", () => {
  beforeEach(async () => {
    // Enrolled as an older contact; mail finds or makes the lowercase one.
    await createTestPerson({ id: "p1", email: "Bob@X.test" });
    await createTestPerson({ id: "p2", email: "bob@x.test" });
    await seedStep();
  });

  it("when a reply is filed under the same address in other capitals", async () => {
    const db = getDb();
    await db.insert(emails).values({
      id: "reply",
      personId: "p2",
      recipient: INBOX,
      subject: "Re: Welcome",
      receivedAt: now(),
      createdAt: now(),
    });
    await stopSequencesAnsweredBy(db, "reply");
    expect((await enrollment()).status).toBe("cancelled");
    expect((await step()).status).toBe("cancelled");
  });

  it("when a direct message is filed under it", async () => {
    expect(await cancelSequencesForPerson(getDb(), "p2")).toBe(1);
    expect((await enrollment()).status).toBe("cancelled");
    expect((await step()).status).toBe("cancelled");
  });
});

it("an enrollment whose first push fails goes on at the next hourly run", async () => {
  const db = getDb();
  await createTestPerson({ id: "p1", email: "bob@x.test" });
  await db.insert(sequences).values({
    id: "seq",
    name: "Welcome",
    steps: '[{"order":1,"templateSlug":"welcome","delayHours":0}]',
    createdAt: 1,
    updatedAt: 1,
  });
  const pushed: string[] = [];
  const withQueue = (send: () => Promise<void>) =>
    ({
      ...(env as object),
      EMAIL_QUEUE: {
        send,
        sendBatch: async (batch: { body: { sequenceEmailId: string } }[]) => {
          pushed.push(...batch.map(({ body }) => body.sequenceEmailId));
        },
      },
    }) as unknown as CloudflareBindings;

  const result = await enrollPersonInSequence({
    db,
    env: withQueue(async () => {
      throw new Error("queue down");
    }),
    sequenceId: "seq",
    allowed: { isAdmin: true },
    enrolledBy: "test-user",
    input: {
      personId: "p1",
      fromAddress: INBOX,
      variables: {},
      skipSteps: [],
      delayOverrides: {},
    },
  }).catch(() => null);

  await handleScheduled(withQueue(async () => {}));
  const [first] = await db.select().from(sequenceEmails);
  expect(pushed).toEqual([first.id]);
  expect(result).toMatchObject({ ok: true });
  const { sender, keys } = fakeSender();
  await processSequenceEmail(db as never, sender, testEnv, first.id);
  expect(keys).toHaveLength(1);
  expect(
    (
      await db
        .select()
        .from(sequenceEmails)
        .where(eq(sequenceEmails.id, first.id))
    )[0].status,
  ).toBe("sent");
});
