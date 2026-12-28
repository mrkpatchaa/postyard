/// <reference types="@cloudflare/vitest-plugin/types" />
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  runMailAgentChat,
  type AgentApprovalLedger,
  type MailAgent,
  type MailAgentEnv,
} from "../agent/mail-agent";
import { agentSessions } from "../db/agent-sessions.schema";
import { auditEvents } from "../db/audit-events.schema";
import { authRateLimits } from "../db/auth-rate-limits.schema";
import { users } from "../db/auth.schema";
import { AUDIT_ACTIONS } from "../lib/audit/events";
import { hashKey } from "../lib/crypto";
import {
  applyMigrations,
  authFetch,
  cleanDb,
  createTestUser,
  getDb,
} from "./helpers";

const MOCK_USAGE = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

// Step 1 reasons slowly and then calls a read-only tool; step 2 answers.
function twoStepModel() {
  let calls = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          stream: simulateReadableStream({
            initialDelayInMs: 50,
            chunkDelayInMs: 60,
            chunks: [
              { type: "reasoning-start" as const, id: "r1" },
              ...Array.from({ length: 8 }, () => ({
                type: "reasoning-delta" as const,
                id: "r1",
                delta: "thinking ",
              })),
              { type: "reasoning-end" as const, id: "r1" },
              {
                type: "tool-call" as const,
                toolCallId: "call-inboxes",
                toolName: "list_inboxes",
                input: "{}",
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: "tool" },
                usage: MOCK_USAGE,
              },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunkDelayInMs: 20,
          chunks: [
            { type: "text-start" as const, id: "t1" },
            {
              type: "text-delta" as const,
              id: "t1",
              delta: "You have no inboxes.",
            },
            { type: "text-end" as const, id: "t1" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: MOCK_USAGE,
            },
          ],
        }),
      };
    },
  });
}

type AgentInstance = {
  approvalLedger: () => AgentApprovalLedger;
  messages: UIMessage[];
  name: string;
  env: MailAgentEnv;
  onChatMessage: (
    onFinish: unknown,
    options?: { body?: Record<string, unknown>; abortSignal?: AbortSignal },
  ) => Promise<Response>;
};

async function startSession(
  apiKey: string,
  envOverrides: Record<string, string> = {},
  model = twoStepModel(),
) {
  const res = await authFetch("/api/agent/sessions", {
    method: "POST",
    apiKey,
    body: JSON.stringify({ title: "Disconnect" }),
  });
  const session = (await res.json()) as { instanceName: string };
  const stub = env.MAIL_AGENT.get(
    env.MAIL_AGENT.idFromName(session.instanceName),
  );
  await runInDurableObject(stub, async (instance) => {
    const agent = instance as unknown as AgentInstance;
    agent.onChatMessage = async (_onFinish, options) =>
      runMailAgentChat({
        db: getDb(),
        env: { ...agent.env, ...envOverrides },
        instanceName: agent.name,
        messages: agent.messages,
        body: options?.body,
        abortSignal: options?.abortSignal,
        modelOverride: model,
        approvalLedger: agent.approvalLedger(),
        persistMessages: (messages) =>
          (instance as unknown as MailAgent).persistMessages(messages),
      });
  });
  return { stub, instanceName: session.instanceName, model };
}

async function connect(instanceName: string, apiKey: string) {
  const res = await exports.default.fetch(
    `http://localhost/agents/mail-agent/${instanceName}`,
    { headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey}` } },
  );
  const ws = res.webSocket;
  if (!ws) throw new Error(`WebSocket upgrade failed: ${res.status}`);
  ws.accept();
  const chunkTypes: string[] = [];
  const errors: string[] = [];
  const frames: Record<string, unknown>[] = [];
  let finishedTurns = 0;
  let closedWith: number | undefined;
  ws.addEventListener("close", ({ code }) => (closedWith = code));
  ws.addEventListener("message", (event) => {
    try {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        body?: string;
        error?: boolean;
        done?: boolean;
      };
      frames.push(frame);
      if (frame.type === "cf_agent_use_chat_response") {
        // The text of an error is not JSON.
        if (frame.error) errors.push(frame.body ?? "");
        if (frame.done) finishedTurns += 1;
      }
      if (frame.type === "cf_agent_use_chat_response" && frame.body) {
        chunkTypes.push((JSON.parse(frame.body) as { type: string }).type);
      }
    } catch {
      // ignore non-JSON frames
    }
  });
  /** Sends a message and waits for its turn to end. */
  const runTurn = async (text: string) => {
    const before = finishedTurns;
    sendTurn(ws, text);
    await waitFor(async () => (finishedTurns > before ? true : undefined));
  };
  const closed = () => waitFor(async () => closedWith);
  return { ws, chunkTypes, errors, frames, runTurn, closed };
}

function sendTurn(ws: WebSocket, text: string) {
  const user: UIMessage = {
    id: `user-${Date.now()}`,
    role: "user",
    parts: [{ type: "text", text }],
  };
  ws.send(
    JSON.stringify({
      id: `req-${Date.now()}`,
      type: "cf_agent_use_chat_request",
      init: {
        method: "POST",
        body: JSON.stringify({ messages: [user], trigger: "submit-message" }),
      },
    }),
  );
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 8000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
}

const transcript = (stub: ReturnType<typeof env.MAIL_AGENT.get>) =>
  runInDurableObject(
    stub,
    (instance) => (instance as unknown as AgentInstance).messages,
  );

const question = (text: string): UIMessage => ({
  id: "ask",
  role: "user",
  parts: [{ type: "text", text }],
});
/** A card that waits for the user's answer. */
const waitingCard: UIMessage = {
  id: "card",
  role: "assistant",
  parts: [
    {
      type: "tool-assign_conversation",
      toolCallId: "call-1",
      state: "approval-requested",
      input: { ref: "received:one", userId: null },
      approval: { id: "approval-1" },
    },
  ],
};
const store = (
  stub: ReturnType<typeof env.MAIL_AGENT.get>,
  messages: UIMessage[],
) =>
  runInDurableObject(stub, (instance) =>
    (instance as unknown as MailAgent).persistMessages(messages),
  );

const answerCard = (ws: WebSocket, approved: boolean, toolCallId = "call-1") =>
  ws.send(
    JSON.stringify({
      type: "cf_agent_tool_approval",
      toolCallId,
      approved,
      autoContinue: true,
    }),
  );

async function persistedAnswer(stub: ReturnType<typeof env.MAIL_AGENT.get>) {
  return waitFor(() =>
    runInDurableObject(stub, async (instance) => {
      const messages = (instance as unknown as AgentInstance).messages;
      const last = messages.at(-1);
      if (last?.role !== "assistant") return undefined;
      if (!last.parts.some((part) => part.type === "text")) return undefined;
      return last.parts.map((part) => part.type);
    }),
  );
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDb();
});

describe("MailAgent turn persistence across a client disconnect", () => {
  it("keeps every step when the client stays connected", async () => {
    const user = await createTestUser({ id: "disc-a", email: "a@example.com" });
    const { stub, instanceName } = await startSession(user.apiKey);
    const { ws } = await connect(instanceName, user.apiKey);

    sendTurn(ws, "Which inboxes can I access?");

    expect(await persistedAnswer(stub)).toEqual([
      "step-start",
      "reasoning",
      "tool-list_inboxes",
      "step-start",
      "text",
    ]);
    ws.close();
  });

  it("keeps every step when the client disconnects mid-reasoning", async () => {
    const user = await createTestUser({ id: "disc-b", email: "b@example.com" });
    const { stub, instanceName } = await startSession(user.apiKey);
    const { ws, chunkTypes } = await connect(instanceName, user.apiKey);

    sendTurn(ws, "Which inboxes can I access?");
    await waitFor(async () =>
      chunkTypes.includes("reasoning-delta") ? true : undefined,
    );
    expect(chunkTypes).not.toContain("tool-input-available");
    ws.close();

    expect(await persistedAnswer(stub)).toEqual([
      "step-start",
      "reasoning",
      "tool-list_inboxes",
      "step-start",
      "text",
    ]);
  });
});

// docs/agent.md#runtime-limits
describe("MailAgent turn limit", () => {
  // The limit is off in the test settings; on here.
  const limitTo = (turns: string) => ({
    DISABLE_PASSKEY_GATE: "false",
    AGENT_TURN_LIMIT_PER_HOUR: turns,
  });

  it("refuses the third turn of a user, in any of their chats", async () => {
    const user = await createTestUser({ id: "turn-a", email: "a@example.com" });
    const first = await startSession(user.apiKey, limitTo("2"));
    const chat = await connect(first.instanceName, user.apiKey);
    await chat.runTurn("One");
    await chat.runTurn("Two");
    expect(chat.errors).toEqual([]);
    const modelCalls = first.model.doStreamCalls.length;
    expect(modelCalls).toBeGreaterThan(0);

    const refusal =
      "Too many messages to the mail agent. Try again in 60 minutes.";
    await chat.runTurn("Three");
    expect(chat.errors).toEqual([refusal]);
    expect(first.model.doStreamCalls).toHaveLength(modelCalls);

    const second = await startSession(user.apiKey, limitTo("2"));
    const otherChat = await connect(second.instanceName, user.apiKey);
    await otherChat.runTurn("Four");
    expect(otherChat.errors).toEqual([refusal]);
    expect(second.model.doStreamCalls).toHaveLength(0);

    const other = await createTestUser({
      id: "turn-b",
      email: "b@example.com",
    });
    const theirs = await startSession(other.apiKey, limitTo("2"));
    const theirChat = await connect(theirs.instanceName, other.apiKey);
    await theirChat.runTurn("Hello");
    expect(theirChat.errors).toEqual([]);
    expect(theirs.model.doStreamCalls.length).toBeGreaterThan(0);

    for (const { ws } of [chat, otherChat, theirChat]) ws.close();
  });

  it("sends the refusal of an approved action as one frame, and keeps it on the card", async () => {
    const user = await createTestUser({ id: "turn-d", email: "d@example.com" });
    const { stub, instanceName, model } = await startSession(
      user.apiKey,
      limitTo("1"),
    );
    const chat = await connect(instanceName, user.apiKey);
    await chat.runTurn("One");
    const modelCalls = model.doStreamCalls.length;
    await store(stub, [question("Unassign it"), waitingCard]);
    const otherTab = await connect(instanceName, user.apiKey);

    // As the web app does: approve, ask for the answer, acknowledge it.
    chat.frames.length = 0;
    chat.ws.addEventListener("message", ({ data }) => {
      const { type, id } = JSON.parse(String(data));
      if (type === "cf_agent_stream_resuming") {
        chat.ws.send(
          JSON.stringify({ type: "cf_agent_stream_resume_ack", id }),
        );
      }
    });
    answerCard(chat.ws, true);
    chat.ws.send(
      JSON.stringify({ type: "cf_agent_stream_resume_request", probeId: "p" }),
    );
    const isAnswer = ({ type }: Record<string, unknown>) =>
      type === "cf_agent_use_chat_response";
    await waitFor(async () => chat.frames.find(isAnswer));

    // A client stops at the first closing frame, so that one has the error.
    expect(chat.frames.map(({ type }) => type)).toContain(
      "cf_agent_stream_resuming",
    );
    expect(chat.frames.find(isAnswer)).toMatchObject({
      done: true,
      error: true,
      body: "Too many messages to the mail agent. Try again in 60 minutes.",
    });
    expect(model.doStreamCalls).toHaveLength(modelCalls);

    // What a reload and the user's other tab show.
    const refused = {
      state: "output-denied",
      approval: {
        id: "approval-1",
        approved: false,
        reason: "Too many messages to the mail agent. Try again in 60 minutes.",
      },
    };
    await waitFor(async () =>
      otherTab.frames.some(({ type }) => type === "cf_agent_chat_messages")
        ? true
        : undefined,
    );
    const shown = otherTab.frames
      .filter(({ type }) => type === "cf_agent_chat_messages")
      .at(-1)?.messages as UIMessage[];
    expect(shown.at(-1)?.parts[0]).toMatchObject(refused);
    expect((await transcript(stub)).at(-1)?.parts[0]).toMatchObject(refused);
    chat.ws.close();
    otherTab.ws.close();
  });

  it("allows 100 turns an hour when no limit is set", async () => {
    const user = await createTestUser({ id: "turn-e", email: "e@example.com" });
    const { instanceName, model } = await startSession(user.apiKey, {
      DISABLE_PASSKEY_GATE: "false",
    });
    await getDb()
      .insert(authRateLimits)
      .values({
        key: `agent:${(await hashKey(user.userId)).slice(0, 40)}|turns`,
        count: 99,
        windowStart: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
    const chat = await connect(instanceName, user.apiKey);
    await chat.runTurn("The hundredth");
    expect(chat.errors).toEqual([]);
    const modelCalls = model.doStreamCalls.length;
    expect(modelCalls).toBeGreaterThan(0);
    await chat.runTurn("One more");
    expect(chat.errors).toHaveLength(1);
    expect(model.doStreamCalls).toHaveLength(modelCalls);
    chat.ws.close();
  });

  it("counts nothing with the limit set to 0", async () => {
    const user = await createTestUser({ id: "turn-c", email: "c@example.com" });
    const { instanceName, model } = await startSession(
      user.apiKey,
      limitTo("0"),
    );
    const chat = await connect(instanceName, user.apiKey);
    await chat.runTurn("One");
    await chat.runTurn("Two");
    const modelCalls = model.doStreamCalls.length;
    await chat.runTurn("Three");

    expect(chat.errors).toEqual([]);
    expect(model.doStreamCalls.length).toBeGreaterThan(modelCalls);
    const counters = await getDb().select().from(authRateLimits);
    expect(counters.filter(({ key }) => key.startsWith("agent:"))).toEqual([]);
    chat.ws.close();
  });
});

// docs/agent.md#sessions-and-authentication
describe("a chat socket that is already open", () => {
  const requests: [string, object][] = [
    ["clear", { type: "cf_agent_chat_clear" }],
    [
      "submit",
      {
        id: "req-late",
        type: "cf_agent_use_chat_request",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [question("Something else")],
            trigger: "submit-message",
          }),
        },
      },
    ],
    ["replace", { type: "cf_agent_chat_messages", messages: [] }],
    [
      "approve",
      {
        type: "cf_agent_tool_approval",
        toolCallId: "call-1",
        approved: true,
        autoContinue: true,
      },
    ],
  ];

  it.each(requests)(
    "closes on %s once its owner is banned, and the transcript stays",
    async (name, frame) => {
      const user = await createTestUser({
        id: `open-${name}`,
        email: `open-${name}@example.com`,
      });
      const { stub, instanceName, model } = await startSession(user.apiKey);
      await store(stub, [question("Unassign it"), waitingCard]);
      const before = await transcript(stub);
      const chat = await connect(instanceName, user.apiKey);
      await getDb()
        .update(users)
        .set({ banned: true })
        .where(eq(users.id, user.userId));

      chat.ws.send(JSON.stringify(frame));

      expect(await chat.closed()).toBe(1008);
      expect(await transcript(stub)).toEqual(before);
      expect(model.doStreamCalls).toHaveLength(0);
    },
  );

  it("closes once its chat is deleted, and stays open for an active owner", async () => {
    const user = await createTestUser({ id: "open-x", email: "x@example.com" });
    const { stub, instanceName } = await startSession(user.apiKey);
    const chat = await connect(instanceName, user.apiKey);
    await chat.runTurn("Which inboxes can I access?");
    const before = await transcript(stub);
    expect(before.length).toBeGreaterThan(1);

    await getDb().delete(agentSessions);
    chat.ws.send(JSON.stringify({ type: "cf_agent_chat_clear" }));
    expect(await chat.closed()).toBe(1008);
    expect(await transcript(stub)).toEqual(before);
  });

  it("closes on a sub-agent path, at a message and when the chat wakes", async () => {
    const alice = await createTestUser({ id: "sub-a", email: "a@example.com" });
    const bob = await createTestUser({ id: "sub-b", email: "b@example.com" });
    const { stub, instanceName } = await startSession(alice.apiKey);
    const theirs = await startSession(bob.apiKey);
    /** A socket from before sub-agent paths were refused. */
    const openSubAgentSocket = async () => {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as Record<string, unknown>).onBeforeSubAgent =
          async () => undefined;
      });
      const res = await stub.fetch(
        `http://localhost/agents/mail-agent/${instanceName}/sub/mail-agent/${theirs.instanceName}`,
        { headers: { Upgrade: "websocket" } },
      );
      const ws = res.webSocket!;
      ws.accept();
      const messages: string[] = [];
      let code: number | undefined;
      ws.addEventListener("message", ({ data }) => messages.push(String(data)));
      ws.addEventListener("close", (event) => (code = event.code));
      return { ws, messages, closed: () => waitFor(async () => code) };
    };

    const first = await openSubAgentSocket();
    sendTurn(first.ws, "Which inboxes can I access?");
    expect(await first.closed()).toBe(1008);
    expect(first.messages.join()).not.toMatch(/cf_agent_(use_)?chat/);

    const own = await connect(instanceName, alice.apiKey);
    const second = await openSubAgentSocket();
    await evictDurableObject(stub as never);
    own.ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    expect(await second.closed()).toBe(1008);
    // Alice's own socket goes on.
    await waitFor(async () =>
      own.frames.find(({ type }) => type === "cf_agent_stream_resume_none"),
    );
    own.ws.close();
  });
});

describe("Deny on an approval card", () => {
  it.each(["1", "0"])(
    "ends the card as denied and is audited once (turn limit %s)",
    async (limit) => {
      const user = await createTestUser({
        id: `deny-${limit}`,
        email: `deny-${limit}@example.com`,
      });
      const { stub, instanceName } = await startSession(user.apiKey, {
        DISABLE_PASSKEY_GATE: "false",
        AGENT_TURN_LIMIT_PER_HOUR: limit,
      });
      const chat = await connect(instanceName, user.apiKey);
      // With a limit of one, the answer to the card is over it.
      await chat.runTurn("One");
      await store(stub, [question("Unassign it"), waitingCard]);
      await runInDurableObject(stub, (instance) =>
        (instance as unknown as AgentInstance).approvalLedger().record([
          {
            approvalId: "approval-1",
            toolCallId: "call-1",
            toolName: "assign_conversation",
            signature: "signature",
            hasInputSchemaInput: false,
            createdAt: Math.floor(Date.now() / 1000),
          },
        ]),
      );

      answerCard(chat.ws, false);
      const denied = () =>
        getDb()
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, AUDIT_ACTIONS.agentActionDenied));
      await waitFor(async () => ((await denied()).length ? true : undefined));
      await chat.runTurn("Anything else?");

      expect(await denied()).toMatchObject([
        {
          actorUserId: user.userId,
          details: JSON.stringify({
            tool: "assign_conversation",
            toolCallId: "call-1",
          }),
        },
      ]);
      chat.ws.close();
    },
  );

  const deniedCalls = async () =>
    (
      await getDb()
        .select({ details: auditEvents.details })
        .from(auditEvents)
        .where(eq(auditEvents.action, AUDIT_ACTIONS.agentActionDenied))
    ).map(({ details }) => JSON.parse(details!).toolCallId);

  it("is audited at once, also while another card waits", async () => {
    const user = await createTestUser({ id: "deny-m", email: "m@example.com" });
    const { stub, instanceName, model } = await startSession(user.apiKey);
    const [first] = waitingCard.parts;
    const second = {
      ...first,
      toolCallId: "call-2",
      approval: { id: "approval-2" },
    } as UIMessage["parts"][number];
    await store(stub, [
      question("Unassign both"),
      { ...waitingCard, parts: [first, second] },
    ]);
    await runInDurableObject(stub, (instance) =>
      (instance as unknown as AgentInstance).approvalLedger().record(
        ["1", "2"].map((n) => ({
          approvalId: `approval-${n}`,
          toolCallId: `call-${n}`,
          toolName: "assign_conversation",
          signature: "signature",
          hasInputSchemaInput: false,
          createdAt: Math.floor(Date.now() / 1000),
        })),
      ),
    );
    const chat = await connect(instanceName, user.apiKey);

    answerCard(chat.ws, false);
    await waitFor(async () =>
      (await deniedCalls()).length ? true : undefined,
    );
    expect(await deniedCalls()).toEqual(["call-1"]);
    expect(model.doStreamCalls).toHaveLength(0);
    expect((await transcript(stub)).at(-1)?.parts).toMatchObject([
      { state: "output-denied" },
      { state: "approval-requested" },
    ]);

    // The second answer starts the turn, which finds both cards denied.
    answerCard(chat.ws, false, "call-2");
    await waitFor(async () => (model.doStreamCalls.length ? true : undefined));
    await persistedAnswer(stub);
    await chat.runTurn("Anything else?");
    expect((await deniedCalls()).sort()).toEqual(["call-1", "call-2"]);
    chat.ws.close();
  });

  it("is audited when the answer comes while the agent still writes", async () => {
    const user = await createTestUser({ id: "deny-w", email: "w@example.com" });
    const call = (toolCallId: string) => ({
      type: "tool-call" as const,
      toolCallId,
      toolName: "assign_conversation",
      input: JSON.stringify({ ref: "received:one", userId: null }),
    });
    const { stub, instanceName } = await startSession(
      user.apiKey,
      {},
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunkDelayInMs: 700,
            chunks: [
              call("call-1"),
              call("call-2"),
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: "tool" },
                usage: MOCK_USAGE,
              },
            ],
          }),
        }),
      }),
    );
    const chat = await connect(instanceName, user.apiKey);
    const turn = chat.runTurn("Unassign both");
    await waitFor(async () =>
      chat.chunkTypes.includes("tool-approval-request") ? true : undefined,
    );
    answerCard(chat.ws, false);
    await turn;

    await waitFor(async () =>
      (await deniedCalls()).length ? true : undefined,
    );
    expect(await deniedCalls()).toEqual(["call-1"]);
    expect(
      (await transcript(stub))
        .at(-1)
        ?.parts.flatMap((part) => ("state" in part ? [part.state] : [])),
    ).toEqual(["output-denied", "approval-requested"]);
    chat.ws.close();
  });
});
