import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { savedReplies } from "../db/saved-replies.schema";
import { inboxPermissions } from "../db/inbox-permissions.schema";
import { senderIdentities } from "../db/sender-identities.schema";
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

const A = "a@postyard.test";
const B = "b@postyard.test";
const C = "c@postyard.test";

let admin: string;
let member: string;
let outsider: string;

async function call(
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await authFetch(path, {
    apiKey,
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const stored = async (id: string) =>
  (await getDb().select().from(savedReplies)).find((r) => r.id === id);

beforeAll(applyMigrations);

beforeEach(async () => {
  await cleanDb();
  const db = getDb();
  ({ apiKey: admin } = await createTestUser({ id: "a1" }));
  ({ apiKey: member } = await createTestUser({
    id: "b2",
    role: "member",
    email: "member@example.com",
  }));
  ({ apiKey: outsider } = await createTestUser({
    id: "c3",
    role: "member",
    email: "outsider@example.com",
  }));
  await db
    .insert(senderIdentities)
    .values([A, B, C].map((email) => ({ email, createdAt: 1, updatedAt: 1 })));
  await db.insert(inboxPermissions).values(
    [A, C].map((email) => ({
      userId: "b2",
      email,
      createdAt: 1,
      createdBy: "a1",
    })),
  );
  await db.insert(savedReplies).values(
    [
      { id: "ra", name: "refund", inbox: A },
      { id: "rb", name: "Secret", inbox: B },
      { id: "rall", name: "Hello", inbox: null },
    ].map((r) => ({ ...r, body: "Hi", createdAt: 1, updatedAt: 1 })),
  );
});

describe("reading", () => {
  const ids = async (key: string, query = "") =>
    (await call(key, "GET", `/api/saved-replies${query}`)).body.map(
      (r: { id: string }) => r.id,
    );

  it("lists everyone's replies and those of the caller's inboxes, by name", async () => {
    expect(await ids(admin)).toEqual(["rall", "ra", "rb"]);
    expect(await ids(member)).toEqual(["rall", "ra"]);
    expect(await ids(outsider)).toEqual(["rall"]);
  });

  it("?inbox= keeps that inbox's and everyone's, and refuses a hidden inbox", async () => {
    expect(await ids(admin, `?inbox=${B.toUpperCase()}`)).toEqual([
      "rall",
      "rb",
    ]);
    expect(await ids(member, `?inbox=${C}`)).toEqual(["rall"]);
    expect(
      (await call(member, "GET", `/api/saved-replies?inbox=${B}`)).status,
    ).toBe(403);
  });
});

it("needs a session, on every route", async () => {
  for (const [method, path] of [
    ["GET", "/api/saved-replies"],
    ["POST", "/api/saved-replies"],
    ["PATCH", "/api/saved-replies/rall"],
    ["DELETE", "/api/saved-replies/rall"],
    ["GET", "/api/people/name?email=ana@example.com"],
  ]) {
    const res = await exports.default.fetch(`http://localhost${path}`, {
      method,
    });
    expect(res.status, `${method} ${path}`).toBe(401);
  }
});

describe("creating", () => {
  const post = (key: string, inbox: string | null, more = {}) =>
    call(key, "POST", "/api/saved-replies", {
      name: " Refund\nsteps ",
      body: " Hi {{first_name|there}}\r\nBye ",
      inbox,
      ...more,
    });

  it("lets a member create one for their inbox, trimmed, with plain line breaks", async () => {
    const res = await post(member, A.toUpperCase());
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String),
      name: "Refund steps",
      body: "Hi {{first_name|there}}\nBye",
      inbox: A,
      updatedAt: expect.any(Number),
    });
    expect(await stored(res.body.id)).toMatchObject({ inbox: A });
  });

  it("refuses a member another inbox and everyone, and lets an admin", async () => {
    expect((await post(member, B)).status).toBe(403);
    expect((await post(member, null)).status).toBe(403);
    expect((await post(outsider, A)).status).toBe(403);
    expect((await post(admin, B)).status).toBe(201);
    expect((await post(admin, null)).status).toBe(201);
  });

  it.each([
    [{ name: "  " }],
    [{ name: "x".repeat(101) }],
    [{ body: " \r\n " }],
    [{ body: "x".repeat(10_001) }],
    [{ body: "Hi {{first_name}}" }],
    [{ body: "Hi {{" }],
    [{ inbox: "nobody@postyard.test" }],
  ])("answers 400 with a sentence for %j", async (bad) => {
    const res = await post(admin, A, bad);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/\.$/);
  });
});

describe("changing and deleting", () => {
  const patch = (key: string, id: string, body: unknown) =>
    call(key, "PATCH", `/api/saved-replies/${id}`, body);
  const del = (key: string, id: string) =>
    call(key, "DELETE", `/api/saved-replies/${id}`);

  it("a member changes and moves a reply within their inboxes", async () => {
    expect((await patch(member, "ra", { name: "New" })).body).toMatchObject({
      name: "New",
      body: "Hi",
      inbox: A,
    });
    expect((await patch(member, "ra", { inbox: C })).status).toBe(200);
    expect(await stored("ra")).toMatchObject({ name: "New", inbox: C });
    expect((await del(member, "ra")).status).toBe(200);
    expect(await stored("ra")).toBeUndefined();
  });

  it("a member cannot move one out of their inboxes, or to everyone", async () => {
    expect((await patch(member, "ra", { inbox: B })).status).toBe(403);
    expect((await patch(member, "ra", { inbox: null })).status).toBe(403);
    expect(await stored("ra")).toMatchObject({ inbox: A });
  });

  it("another inbox's reply does not exist for a member; everyone's is read-only", async () => {
    for (const [key, id, status] of [
      [member, "rb", 404],
      [outsider, "ra", 404],
      [member, "rall", 403],
      [outsider, "rall", 403],
      [admin, "nope", 404],
    ] as const) {
      expect((await patch(key, id, { name: "X" })).status).toBe(status);
      expect((await del(key, id)).status).toBe(status);
    }
    expect(await stored("rb")).toMatchObject({ name: "Secret" });
    expect(await stored("rall")).toMatchObject({ name: "Hello" });
  });

  it("an admin changes and deletes any, and moves one to everyone", async () => {
    expect((await patch(admin, "rb", { inbox: null })).status).toBe(200);
    expect(await stored("rb")).toMatchObject({ inbox: null });
    expect((await patch(admin, "rall", { body: "{{oops}}" })).status).toBe(400);
    expect((await del(admin, "rall")).status).toBe(200);
  });
});

describe("GET /api/people/name", () => {
  const name = async (key: string, email: string) =>
    (
      await call(
        key,
        "GET",
        `/api/people/name?email=${encodeURIComponent(email)}`,
      )
    ).body.name;

  it("gives the exact person's name, only from the caller's inboxes", async () => {
    await createTestPerson({ id: "p1", email: "ana@x.com", name: "Ana" });
    await createTestPerson({ id: "p2", email: "bea@x.com", name: "Bea" });
    await createTestPerson({ id: "p3", email: "cy@x.com", name: "Cy" });
    await createTestEmail({ id: "e1", personId: "p1", recipient: A });
    await createTestEmail({
      id: "e2",
      personId: "p2",
      recipient: B,
      messageId: "m2",
    });
    await createTestSentEmail({ id: "s3", personId: "p3", fromAddress: A });

    expect(await name(member, " ANA@x.com")).toBe("Ana");
    expect(await name(member, "cy@x.com")).toBe("Cy");
    expect(await name(member, "na@x.com")).toBeNull();
    expect(await name(member, "bea@x.com")).toBeNull();
    expect(await name(outsider, "ana@x.com")).toBeNull();
    expect(await name(admin, "bea@x.com")).toBe("Bea");
  });
});
