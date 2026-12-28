// docs/agent.md#runtime-limits: the chat says so when a turn is over the limit.
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense } from "react";
import { expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import AgentChatSession from "@/agent/AgentChatSession";

const socket = vi.hoisted(() => ({
  target: new EventTarget(),
  sent: [] as { type: string; id?: string }[],
}));

// A socket the test answers for; the chat hook on top of it is the real one.
vi.mock("agents/react", () => {
  const name = "u-user-s-limit";
  const agent = {
    _pkurl: `ws://localhost:3000/agents/mail-agent/${name}?_pk=1`,
    _pk: name,
    _url: null,
    addEventListener: socket.target.addEventListener.bind(socket.target),
    removeEventListener: socket.target.removeEventListener.bind(socket.target),
    dispatchEvent: socket.target.dispatchEvent.bind(socket.target),
    send: (data: string) => socket.sent.push(JSON.parse(data)),
    close: () => {},
    agent: "MailAgent",
    id: "fake-agent",
    name,
    path: [{ agent: "MailAgent", name }],
    getHttpUrl: () => `http://localhost:3000/agents/mail-agent/${name}`,
  };
  return { useAgent: () => agent };
});
vi.mock("@/agent/AgentContext", () => ({
  useAgentContext: () => ({ context: {} }),
}));
vi.mock("@/lib/api", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api")>("@/lib/api")),
  fetchAgentApprovalSummary: async () => ({ summary: "Unassign it" }),
}));

async function open() {
  await act(async () => {
    render(
      <MemoryRouter>
        <Suspense>
          <AgentChatSession
            session={{
              id: "limit",
              title: "Limit",
              createdAt: 1,
              updatedAt: 1,
              archivedAt: null,
              instanceName: "u-user-s-limit",
            }}
            onOpenCompose={() => {}}
            onFirstUserMessage={() => {}}
          />
        </Suspense>
      </MemoryRouter>,
    );
  });
}

const transcript = (part: Record<string, unknown>) => [
  { id: "user-1", role: "user", parts: [{ type: "text", text: "Unassign" }] },
  {
    id: "assistant-1",
    role: "assistant",
    parts: [
      {
        type: "tool-assign_conversation",
        toolCallId: "call-1",
        input: { ref: "received:one", userId: null },
        ...part,
      },
    ],
  },
];

it("tells the user when the approved action was refused by the turn limit", async () => {
  const stored = transcript({
    state: "approval-requested",
    approval: { id: "approval-1" },
  });
  vi.stubGlobal("fetch", async () => Response.json(stored));
  const receive = (frame: Record<string, unknown>) =>
    socket.target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await waitFor(() =>
    expect(socket.sent.map(({ type }) => type)).toContain(
      "cf_agent_tool_approval",
    ),
  );

  // The worker's answer over the limit, in the order it sends it: the card
  // ends as refused, the error closes the turn, and the late acknowledgement
  // gets an empty closing frame.
  const refusal =
    "Too many messages to the mail agent. Try again in 60 minutes.";
  const answered = transcript({
    state: "approval-responded",
    approval: { id: "approval-1", approved: true },
  });
  const refused = transcript({
    state: "output-denied",
    approval: { id: "approval-1", approved: false, reason: refusal },
  });
  const response = { type: "cf_agent_use_chat_response", id: "turn-1" };
  await act(async () => {
    receive({ type: "cf_agent_message_updated", message: answered[1] });
    receive({ type: "cf_agent_stream_pending", id: "turn-1" });
    receive({ type: "cf_agent_stream_resuming", id: "turn-1" });
  });
  await waitFor(() =>
    expect(socket.sent).toContainEqual({
      type: "cf_agent_stream_resume_ack",
      id: "turn-1",
    }),
  );
  await act(async () => {
    receive({ type: "cf_agent_chat_messages", messages: refused });
    receive({
      ...response,
      body: refusal,
      done: true,
      error: true,
      continuation: true,
    });
    receive({ ...response, body: "", done: true, replay: true });
  });

  expect((await screen.findByTestId("agent-chat-error")).textContent).toBe(
    refusal,
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(screen.queryByText("Approved")).toBeNull();
});

it("shows a refused action from the stored chat, and asks again on Retry", async () => {
  const refusal =
    "Too many messages to the mail agent. Try again in 60 minutes.";
  const stored = transcript({
    state: "output-denied",
    approval: { id: "approval-1", approved: false, reason: refusal },
  });
  vi.stubGlobal("fetch", async () => Response.json(stored));
  await open();

  expect(await screen.findByText(refusal)).toBeTruthy();
  expect(screen.queryByText("Approved")).toBeNull();
  socket.sent.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(socket.sent.map(({ type }) => type)).toContain(
      "cf_agent_use_chat_request",
    ),
  );
});

it("offers Retry when the refused action is not the last card", async () => {
  const refusal =
    "Too many messages to the mail agent. Try again in 60 minutes.";
  const [asked, answer] = transcript({
    state: "output-denied",
    approval: { id: "approval-1", approved: false, reason: refusal },
  });
  const declined = {
    ...(answer.parts[0] as Record<string, unknown>),
    toolCallId: "call-2",
    approval: { id: "approval-2", approved: false },
  };
  const stored = [asked, { ...answer, parts: [...answer.parts, declined] }];
  vi.stubGlobal("fetch", async () => Response.json(stored));
  await open();

  expect(await screen.findByText(refusal)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
});
