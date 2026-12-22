import { env } from "cloudflare:workers";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestEmail,
  createTestPerson,
  createTestSentEmail,
  createTestUser,
  getDb,
} from "./helpers";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { mailboxes } from "../db/mailboxes.schema";
import { messageMailboxes } from "../db/message-mailboxes.schema";
import { CORE_CAPABILITY, MAIL_CAPABILITY } from "../jmap/constants";
import worker from "../index";
import { acct, mbx, rid, sid, sys } from "./jmap-ids";

const MINE = "write@postyard.test";
const OTHER = "other-write@postyard.test";

async function member() {
  const { userId, apiKey } = await createTestUser({
    id: "jmap-writer",
    role: "member",
    email: "writer@example.com",
  });
  await getDb()
    .insert(inboxPermissions)
    .values({
      userId,
      email: MINE,
      createdAt: Math.floor(Date.now() / 1000),
      createdBy: null,
    });
  return { userId, apiKey };
}

async function jmapJson(apiKey: string, methodCalls: unknown[]) {
  const response = await authFetch("/jmap/api", {
    method: "POST",
    apiKey,
    body: JSON.stringify({
      using: [CORE_CAPABILITY, MAIL_CAPABILITY],
      methodCalls,
    }),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    methodResponses: [string, Record<string, any>, string][];
  }>;
}

async function emailGet(apiKey: string, userId: string, id: string) {
  const result = await jmapJson(apiKey, [
    ["Email/get", { accountId: acct(userId), ids: [id] }, "g"],
  ]);
  return result.methodResponses[0][1];
}

async function emailSet(
  apiKey: string,
  userId: string,
  update: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const result = await jmapJson(apiKey, [
    ["Email/set", { accountId: acct(userId), update, ...extra }, "s"],
  ]);
  return result.methodResponses[0];
}

/**
 * env.DB that counts queries the way D1's per-invocation limit does: one per
 * statement run on its own, one per batch.
 */
function countingD1(): { db: D1Database; queries: () => number } {
  let count = 0;
  const real = new WeakMap<object, unknown>();
  const wrap = (statement: any): any => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        const value = target[prop];
        if (prop === "bind") {
          return (...args: unknown[]) => wrap(value.apply(target, args));
        }
        if (
          prop === "run" ||
          prop === "all" ||
          prop === "first" ||
          prop === "raw"
        ) {
          return (...args: unknown[]) => {
            count += 1;
            return value.apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, statement);
    return proxy;
  };
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => wrap(target.prepare(query));
      }
      if (prop === "batch") {
        return (statements: object[]) => {
          count += 1;
          return target.batch(
            statements.map((s) => (real.get(s) ?? s) as D1PreparedStatement),
          );
        };
      }
      if (prop === "exec") {
        return (query: string) => {
          count += 1;
          return target.exec(query);
        };
      }
      const value = (target as any)[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, queries: () => count };
}

/**
 * One Email/set that gives every id these mailboxes, through the real
 * worker. Expects all of them updated, and returns the D1 queries it took.
 */
async function setAllCounted(
  apiKey: string,
  userId: string,
  ids: string[],
  mailboxIds: Record<string, boolean>,
): Promise<number> {
  const counted = countingD1();
  const response = await worker.fetch!(
    new Request("http://localhost/jmap/api", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        using: [CORE_CAPABILITY, MAIL_CAPABILITY],
        methodCalls: [
          [
            "Email/set",
            {
              accountId: acct(userId),
              update: Object.fromEntries(ids.map((id) => [id, { mailboxIds }])),
            },
            "s",
          ],
        ],
      }),
    }) as any,
    { ...env, DB: counted.db } as unknown as CloudflareBindings,
    {
      waitUntil: () => {},
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    methodResponses: [string, Record<string, any>, string][];
  };
  expect(body.methodResponses[0][0]).toBe("Email/set");
  expect(body.methodResponses[0][1].notUpdated ?? null).toBeNull();
  expect(Object.keys(body.methodResponses[0][1].updated)).toHaveLength(
    ids.length,
  );
  expect(counted.queries()).toBeGreaterThan(0);
  return counted.queries();
}

describe("JMAP Email/set", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function seedReceived() {
    const auth = await member();
    await createTestPerson({
      id: "jmap-write-person",
      email: "person@example.com",
    });
    await createTestEmail({
      id: "jmap-write-email",
      personId: "jmap-write-person",
      recipient: MINE,
      messageId: "jmap-write-email@example.com",
    });
    await getDb().insert(mailboxes).values({
      id: "jmap-write-folder",
      inbox: MINE,
      name: "Folder",
      role: null,
      parentId: null,
      sortOrder: 0,
      createdBy: auth.userId,
      createdAt: 1,
      updatedAt: 1,
    });
    return auth;
  }

  it("updates keyword patches and full keyword objects", async () => {
    const { userId, apiKey } = await seedReceived();
    let response = await emailSet(apiKey, userId, {
      [rid("jmap-write-email")]: { "keywords/$seen": true },
    });
    expect(response[0]).toBe("Email/set");
    expect(response[1].updated).toEqual({
      [rid("jmap-write-email")]: null,
    });

    let get = await emailGet(apiKey, userId, rid("jmap-write-email"));
    expect(get.list[0].keywords).toEqual({ $seen: true });

    response = await emailSet(apiKey, userId, {
      [rid("jmap-write-email")]: {
        keywords: { $flagged: true },
      },
    });
    expect(response[0]).toBe("Email/set");
    get = await emailGet(apiKey, userId, rid("jmap-write-email"));
    expect(get.list[0].keywords).toEqual({ $flagged: true });
  });

  it("moves a full set of messages to Junk and back within D1's query limit", async () => {
    const { userId, apiKey } = await seedReceived();
    const rawIds: string[] = [];
    for (let index = 0; index < 255; index += 1) {
      const id = `jmap-bulk-${String(index).padStart(3, "0")}`;
      await createTestEmail({
        id,
        personId: "jmap-write-person",
        recipient: MINE,
        messageId: `${id}@example.com`,
      });
      rawIds.push(id);
    }
    rawIds.push("jmap-write-email");
    const ids = rawIds.map((id) => rid(id));

    for (const role of ["junk", "inbox"] as const) {
      const queries = await setAllCounted(apiKey, userId, ids, {
        [sys(MINE, role)]: true,
      });
      expect(queries, `${role}: D1 queries`).toBeLessThan(100);
    }

    let get = await emailGet(apiKey, userId, ids[0]);
    expect(get.list[0].mailboxIds).toEqual({ [sys(MINE, "inbox")]: true });

    // Each message in folders of its own, all sent to the same one.
    const folders = Array.from({ length: 12 }, (_, index) => ({
      id: `jmap-bulk-folder-${index}`,
      inbox: MINE,
      name: `Bulk ${index}`,
      role: null,
      parentId: null,
      sortOrder: index + 1,
      createdBy: userId,
      createdAt: 1,
      updatedAt: 1,
    }));
    for (const folder of folders)
      await getDb().insert(mailboxes).values(folder);
    for (let start = 0; start < rawIds.length; start += 5) {
      await getDb()
        .insert(messageMailboxes)
        .values(
          rawIds.slice(start, start + 5).flatMap((id, offset) => {
            const index = start + offset;
            const own = [index % 12, (index * 5 + 3) % 12, (index >> 2) % 12];
            return [...new Set(own.slice(0, 1 + (index % 3)))].map((n) => ({
              messageKind: "received" as const,
              messageId: id,
              mailboxId: folders[n].id,
              addedBy: userId,
              addedAt: 1,
            }));
          }),
        );
    }
    const target = {
      [sys(MINE, "inbox")]: true,
      [mbx("jmap-write-folder")]: true,
    };
    expect(
      await setAllCounted(apiKey, userId, ids, target),
      "folders: D1 queries",
    ).toBeLessThan(100);
    for (const id of [ids[0], ids[7], ids[255]]) {
      get = await emailGet(apiKey, userId, id);
      expect(get.list[0].mailboxIds).toEqual(target);
    }
  });

  it("moves mail through system mailboxes and custom folders", async () => {
    const { userId, apiKey } = await seedReceived();
    const id = rid("jmap-write-email");

    for (const role of ["archive", "junk", "trash"] as const) {
      const response = await emailSet(apiKey, userId, {
        [id]: { mailboxIds: { [sys(MINE, role)]: true } },
      });
      expect(response[0]).toBe("Email/set");
      const get = await emailGet(apiKey, userId, id);
      expect(get.list[0].mailboxIds).toEqual({
        [sys(MINE, role)]: true,
      });
    }

    let response = await emailSet(apiKey, userId, {
      [id]: {
        mailboxIds: {
          [sys(MINE, "inbox")]: true,
          [mbx("jmap-write-folder")]: true,
        },
      },
    });
    expect(response[0]).toBe("Email/set");
    let get = await emailGet(apiKey, userId, id);
    expect(get.list[0].mailboxIds).toEqual({
      [sys(MINE, "inbox")]: true,
      [mbx("jmap-write-folder")]: true,
    });

    response = await emailSet(apiKey, userId, {
      [id]: { [`mailboxIds/${mbx("jmap-write-folder")}`]: null },
    });
    expect(response[0]).toBe("Email/set");
    get = await emailGet(apiKey, userId, id);
    expect(get.list[0].mailboxIds).toEqual({
      [sys(MINE, "inbox")]: true,
    });
  });

  it("rejects invalid patch and keyword targets", async () => {
    const { userId, apiKey } = await seedReceived();
    const id = rid("jmap-write-email");

    let response = await emailSet(apiKey, userId, {
      [id]: { subject: "nope" },
    });
    expect(response[1].notUpdated[id]).toEqual({ type: "invalidPatch" });

    response = await emailSet(apiKey, userId, {
      [id]: { "keywords/$draft": true },
    });
    expect(response[1].notUpdated[id]).toEqual({
      type: "invalidProperties",
      properties: ["keywords"],
    });

    response = await emailSet(apiKey, userId, {
      [id]: { keywords: {}, "keywords/$seen": true },
    });
    expect(response[1].notUpdated[id]).toEqual({ type: "invalidPatch" });

    response = await emailSet(apiKey, userId, {
      [id]: { "keywords/$seen": false },
    });
    expect(response[1].notUpdated[id]).toEqual({ type: "invalidPatch" });
  });

  it("rejects every invalid mailbox target before writing", async () => {
    const { userId, apiKey } = await seedReceived();
    const id = rid("jmap-write-email");
    const cases = [
      {},
      { [sys(MINE, "inbox")]: true, [mbx("missing")]: true },
      {
        [sys(MINE, "inbox")]: true,
        [sys(MINE, "archive")]: true,
      },
      { [sys(MINE, "drafts")]: true },
      { [sys(MINE, "sent")]: true },
      { [sys(OTHER, "inbox")]: true },
    ];

    for (const mailboxIds of cases) {
      const response = await emailSet(apiKey, userId, {
        [id]: { mailboxIds },
      });
      expect(response[1].notUpdated[id]).toEqual({
        type: "invalidProperties",
        properties: ["mailboxIds"],
      });
    }

    const get = await emailGet(apiKey, userId, id);
    expect(get.list[0].mailboxIds).toEqual({
      [sys(MINE, "inbox")]: true,
    });
  });

  it("keeps sent mail seen and only allows Sent or Trash", async () => {
    const { userId, apiKey } = await member();
    await createTestSentEmail({
      id: "jmap-write-sent",
      fromAddress: MINE,
      toAddress: "person@example.com",
    });
    const id = sid("jmap-write-sent");

    let response = await emailSet(apiKey, userId, {
      [id]: { "keywords/$seen": null },
    });
    expect(response[1].notUpdated[id]).toEqual({
      type: "invalidProperties",
      properties: ["keywords"],
    });

    response = await emailSet(apiKey, userId, {
      [id]: { mailboxIds: { [sys(MINE, "trash")]: true } },
    });
    expect(response[0]).toBe("Email/set");
    let get = await emailGet(apiKey, userId, id);
    expect(get.list[0].mailboxIds).toEqual({
      [sys(MINE, "trash")]: true,
    });

    response = await emailSet(apiKey, userId, {
      [id]: { mailboxIds: { [sys(MINE, "sent")]: true } },
    });
    expect(response[0]).toBe("Email/set");
    get = await emailGet(apiKey, userId, id);
    expect(get.list[0].mailboxIds).toEqual({
      [sys(MINE, "sent")]: true,
    });
  });

  it("returns notFound for unknown and out-of-scope ids", async () => {
    const { userId, apiKey } = await seedReceived();
    await createTestEmail({
      id: "other-inbox-email",
      personId: "jmap-write-person",
      recipient: OTHER,
      messageId: "other-inbox-email@example.com",
    });

    const response = await emailSet(apiKey, userId, {
      [rid("missing")]: { "keywords/$seen": true },
      [rid("other-inbox-email")]: { "keywords/$seen": true },
    });
    expect(response[1].notUpdated).toEqual({
      [rid("missing")]: { type: "notFound" },
      [rid("other-inbox-email")]: { type: "notFound" },
    });
  });

  it("enforces state, forbids create/destroy, and caps updates", async () => {
    const { userId, apiKey } = await seedReceived();
    const id = rid("jmap-write-email");

    let response = await emailSet(
      apiKey,
      userId,
      { [id]: { "keywords/$seen": true } },
      { ifInState: "wrong-state" },
    );
    expect(response).toEqual(["error", { type: "stateMismatch" }, "s"]);

    const result = await jmapJson(apiKey, [
      [
        "Email/set",
        {
          accountId: acct(userId),
          create: { draft1: {} },
          destroy: [id],
        },
        "f",
      ],
    ]);
    expect(result.methodResponses[0][0]).toBe("Email/set");
    expect(result.methodResponses[0][1].notCreated).toEqual({
      draft1: { type: "invalidProperties", properties: ["mailboxIds"] },
    });
    expect(result.methodResponses[0][1].notDestroyed).toEqual({
      [id]: { type: "forbidden" },
    });

    const tooMany = Object.fromEntries(
      Array.from({ length: 257 }, (_, index) => [
        rid(`too-many-${index}`),
        { "keywords/$seen": true },
      ]),
    );
    response = await emailSet(apiKey, userId, tooMany);
    expect(response[0]).toBe("error");
    expect(response[1].type).toBe("requestTooLarge");

    // RFC 8620: maxObjectsInSet covers destroy as well.
    const tooManyDestroys = await jmapJson(apiKey, [
      [
        "Email/set",
        {
          accountId: acct(userId),
          destroy: Array.from({ length: 257 }, (_, index) =>
            rid(`too-many-${index}`),
          ),
        },
        "d",
      ],
    ]);
    expect(tooManyDestroys.methodResponses[0][0]).toBe("error");
    expect(tooManyDestroys.methodResponses[0][1].type).toBe("requestTooLarge");
  });

  it("keeps states stable across time and accepts ifInState by seq and fingerprint", async () => {
    vi.setSystemTime(new Date("2026-09-23T12:00:00.000Z"));
    const { userId, apiKey } = await seedReceived();
    const id = rid("jmap-write-email");

    const first = await emailGet(apiKey, userId, id);
    vi.setSystemTime(new Date("2026-09-23T12:05:00.000Z"));
    const second = await emailGet(apiKey, userId, id);
    expect(second.state).toBe(first.state);

    let response = await emailSet(
      apiKey,
      userId,
      { [id]: { "keywords/$seen": true } },
      { ifInState: first.state },
    );
    expect(response[0]).toBe("Email/set");

    const current = await emailGet(apiKey, userId, id);
    const [version, seq, issuedAt, fp] = current.state.split("-");
    const differentSeq = `${version}-${Number(seq) + 1}-${issuedAt}-${fp}`;
    response = await emailSet(
      apiKey,
      userId,
      { [id]: { "keywords/$flagged": true } },
      { ifInState: differentSeq },
    );
    expect(response).toEqual(["error", { type: "stateMismatch" }, "s"]);
  });

  it("feeds successful Email/set writes into Email/changes", async () => {
    const { userId, apiKey } = await seedReceived();
    const id = rid("jmap-write-email");
    const before = await emailGet(apiKey, userId, id);

    const response = await emailSet(apiKey, userId, {
      [id]: { "keywords/$flagged": true },
    });
    expect(response[0]).toBe("Email/set");

    const changes = await jmapJson(apiKey, [
      [
        "Email/changes",
        { accountId: acct(userId), sinceState: before.state },
        "c",
      ],
    ]);
    expect(changes.methodResponses[0][1].updated).toContain(id);
  });

  it("advertises writable rights, including Drafts", async () => {
    const { userId, apiKey } = await seedReceived();
    const result = await jmapJson(apiKey, [
      [
        "Mailbox/get",
        {
          accountId: acct(userId),
          ids: [
            sys(MINE, "inbox"),
            sys(MINE, "drafts"),
            mbx("jmap-write-folder"),
          ],
        },
        "m",
      ],
    ]);
    type MailboxResult = {
      id: string;
      myRights: Record<string, boolean>;
    };
    const mailboxList = result.methodResponses[0][1].list as MailboxResult[];
    const byId = new Map<string, MailboxResult>(
      mailboxList.map((row) => [row.id, row]),
    );
    expect(byId.get(sys(MINE, "inbox")).myRights).toMatchObject({
      mayReadItems: true,
      mayAddItems: true,
      mayRemoveItems: true,
      maySetSeen: true,
      maySetKeywords: true,
      mayCreateChild: false,
      mayRename: false,
      mayDelete: false,
      maySubmit: false,
    });
    expect(byId.get(mbx("jmap-write-folder")).myRights).toMatchObject({
      mayAddItems: true,
      mayRemoveItems: true,
      maySetSeen: true,
      maySetKeywords: true,
    });
    expect(byId.get(sys(MINE, "drafts")).myRights).toMatchObject({
      mayReadItems: true,
      mayAddItems: true,
      mayRemoveItems: true,
      maySetSeen: true,
      maySetKeywords: true,
      maySubmit: false,
    });
  });
});
