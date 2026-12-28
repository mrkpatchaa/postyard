[Postyard](../README.md) › [Docs](README.md) › **Native mail agent**

# Native mail agent

![The mail agent panel summarizing unread mail on Workers AI](screenshots/mail-agent.jpg)

Postyard has a native in-app mail agent. The runtime is implemented as a
Cloudflare Durable Object (`MailAgent`) using the Cloudflare `agents` SDK and
`@cloudflare/ai-chat`; chat transcripts live in that Durable Object's SQLite
storage. Mail data remains in D1, and every mail read or mutation goes through
the same permission-scoped services used elsewhere in Postyard. An
authenticated side panel is the UI on top of that runtime.

## In-app panel

The agent button (a robot icon) in the header of every layout (default,
Gmail-style and Outlook-style, see [Appearance](appearance.md)) opens a side
panel from any authenticated page. The keyboard shortcut is **⌘J** on macOS and **Ctrl+J** on
other platforms; pressing it again closes the panel. From 1024 px wide the panel sits beside
the page, and the open/closed preference is stored locally in the browser. On a
narrower screen it lies over the page and starts closed after a reload. While it is open
there, the page behind it cannot be used, also not from the keyboard; Escape or a press
beside the panel closes it. It also closes when you go to another page, start a new
message, open a draft from the chat, or make the screen narrower while a window is open.
Closing it there only puts it out of sight: the
session, the text you have not sent and an answer that is still being written are there
when you open it again, until you reload.

The panel lists the caller's agent sessions and supports creating, renaming,
archiving/restoring, and deleting them. A session's transcript stays in its
Durable Object while the D1 `agent_sessions` row is the permission-scoped
directory entry used to find it.

Assistant text is rendered as sanitized Markdown. Markdown images are
intentionally not rendered: model output and quoted mail are untrusted, and an
`<img>` would make the browser automatically fetch a remote URL (including
tracking pixels) without an explicit user action. Links remain clickable after
sanitization. Reasoning parts normally stay hidden. Once an assistant message
is complete, reasoning is rendered through the same sanitizer only when there
is no non-empty final text: for a message with tools, only reasoning after the
last tool call is eligible; for a message with no tools, its reasoning can be
the fallback answer. The active submitted/streaming message never uses this
fallback, so reasoning cannot flash before a tool call or final text arrives.

Admins can set up to 4000 characters of **Agent instructions** for each inbox on
the **Inboxes** admin page. When the current navigation context identifies that
inbox, those instructions are appended to the agent prompt. They guide behavior
only; they never grant inbox access or override the runtime's permission checks.

If no Anthropic key, OpenAI key, or Workers AI binding is available, the panel
stays usable for session management but disables chat input and shows the
provider-configuration hint described below.

## Suggested replies

Suggested replies are opt-in per inbox. An admin enables **Auto-suggest replies**
on the **Inboxes** page; disabled inboxes never enqueue this work.

For each eligible received message, Postyard runs the
[prompt-injection check](#prompt-safety) and, only when it finds the message
safe (the first word of the check's final text is `SAFE`, case-insensitive,
ignoring surrounding Markdown/punctuation), makes one model call to draft a
reply. Suggested replies run the check even when the admin switch is off. Mail that is already Junk, carries
automated/list headers, arrives after the setting was disabled, or has no
configured model provider is skipped. The consumer re-checks the message,
inbox setting, spam/trash state, and existing suggestion before generating, so
stale or duplicate queue deliveries are harmless.

The drafting call has no tools. The current message and up to 10 recent messages
from the same person in the same inbox are quoted as untrusted data, and each
body is truncated to 4000 characters. Earlier received messages the check
flagged are left out of that history; ones never checked stay in, quoted as
untrusted. Inbox **Agent instructions**, when set,
are included as trusted administrator guidance. The result is stored as plain
text for a human to review, use, edit, or dismiss. Drafting instructions require
facts to come from the quoted messages or trusted inbox instructions; unknown
answers should be acknowledged rather than invented. Suggested replies omit
signatures because the configured inbox signature is appended by the reply
composer when the human sends. Trailing placeholder-only sign-offs are removed,
while placeholders embedded in substantive copy make the suggestion fail
closed. **Nothing is ever sent by this feature.**

Cost per eligible message is therefore one check (none when AI filing or the
agent already checked the message) plus one generation call. The check and
draft calls disable reasoning for providers that support the AI SDK's unified
reasoning option, and the Workers AI call also disables Kimi/GLM thinking
explicitly. A flag, a timeout, missing final text, a request the provider will
never accept, or any first final-text word other than `SAFE` creates no
suggestion; another model error is retried by the queue. An empty final draft
is never stored.

## Provider selection

The agent selects exactly one provider per turn, in this order:

1. `ANTHROPIC_API_KEY` → Anthropic
2. `OPENAI_API_KEY` → OpenAI
3. `AI` binding → Cloudflare Workers AI
4. none of the above → a clear "Mail agent is not configured" response

The default models live in
`worker/src/lib/agent/constants.ts`:

| Provider   | Default model                              |
| ---------- | ------------------------------------------ |
| Anthropic  | `claude-sonnet-5`                          |
| OpenAI     | `gpt-5.6-sol`                              |
| Workers AI | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` |

Set `AGENT_MODEL` to override the default for whichever provider wins
precedence. The OpenAI default can be tier-gated by OpenAI account/project
access; if that model is unavailable to your project, set `AGENT_MODEL` to a
model that project can use.

### Anthropic

For production:

```bash
wrangler secret put ANTHROPIC_API_KEY
```

For local development, add `ANTHROPIC_API_KEY=...` to your gitignored
`.dev.vars`.

When `ANTHROPIC_API_KEY` is present and non-empty it takes precedence over
OpenAI and Workers AI.

### OpenAI

For production:

```bash
wrangler secret put OPENAI_API_KEY
```

For local development, add `OPENAI_API_KEY=...` to `.dev.vars`.

OpenAI is selected only when Anthropic is not configured. If the default model
is not available to your OpenAI project, set `AGENT_MODEL` as described
above.

### Cloudflare Workers AI

The committed `wrangler.jsonc.example` and `wrangler.jsonc.ci` include an
`AI` binding named `AI`. With no Anthropic or OpenAI key, the agent uses that
binding.

The default Workers AI model, `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, requires the
Cloudflare Workers Paid plan. Workers AI usage is billed/limited according to
the Cloudflare account's plan. Anthropic and OpenAI usage is billed by those
providers instead.

Workers AI has no local simulation: a Vite dev server with the `AI` binding
uses a remote binding and therefore needs Cloudflare authentication. The repo's
E2E workflow removes `AI` only from its temporary `wrangler.jsonc` copy
because that suite does not exercise the native agent; the committed CI/example
configs keep the required binding.

### `AGENT_MODEL`

`AGENT_MODEL` is not a secret. In production, add it to the Worker's
`vars` section; locally it may also be supplied through `.dev.vars`. It
overrides only the selected provider's model and does not alter provider
precedence.

### `TRIAGE_MODEL`

[AI filing](automations.md#ai-filing) uses the same provider as the agent.
Set `TRIAGE_MODEL` (a variable, like `AGENT_MODEL`) to file with a different
model of that provider, a cheaper one for instance, while the agent keeps
`AGENT_MODEL`. Unset, filing uses `AGENT_MODEL` or the provider's default.

### `GUARD_MODEL`

The [prompt-injection check](#prompt-safety) uses the same provider as the
agent. Set `GUARD_MODEL` (a variable, like `AGENT_MODEL`) to run it on a
different model of that provider. Unset, it uses `TRIAGE_MODEL`, then
`AGENT_MODEL`, then the provider's default. The variable names a model only;
it never changes which provider is used (an Anthropic key, then an OpenAI key,
then Workers AI).

A small, cheap model is the intent: the check answers one word. With Workers
AI, a small current model such as `@cf/ibm-granite/granite-4.0-h-micro` keeps
the check off the chat model. Workers AI retires models over time, so check
the [model list](https://developers.cloudflare.com/workers-ai/models/) before
you pick one.

## Sessions and authentication

The D1 table `agent_sessions` is the caller-owned session directory. It stores
an id, owner, title, timestamps, and archive state. It does **not** store chat
transcripts.

Authenticated session management is exposed at:

- `GET /api/agent/sessions`
- `POST /api/agent/sessions`
- `PATCH /api/agent/sessions/{id}`
- `DELETE /api/agent/sessions/{id}`

All four routes are caller-only and use the same BetterAuth-session/API-key
resolution as the rest of `/api/*`.

Each Durable Object instance is named:

```text
u-<userId>-s-<sessionId>
```

Agent traffic is routed under `/agents/mail-agent/*` before the SPA catch-all.
Both the SDK's `onBeforeConnect` and `onBeforeRequest` hooks re-resolve the
request's BetterAuth session or API key and reject an instance that does not
belong to the caller.

A socket that is already open is checked again at every message, before the chat
library handles it: the chat must still exist and its owner must not be banned.
If not, all sockets of the chat close with code `1008` and the transcript stays
as it was. If the check itself fails, the socket closes with `1011` and the
client connects again. Chats have no sub-agents: a request, a message or a turn
on a `/sub/` path is refused before any user is looked up, and a socket still
open on one closes when the chat wakes.

The Durable Object does not trust lifecycle props for identity. At the start of
every chat turn it matches `this.name` against the D1 session row, joins the
owning user, and loads that user's current role. If the session row is gone, the
turn returns 404 with nothing added to the transcript. Every individual mail tool call then re-reads the user row
again before resolving `AllowedInboxes`, so a role or inbox-permission change
takes effect between steps of the same model turn.

Deleting `/api/agent/sessions/{id}` removes the D1 session registration and
causes later turns for that instance to be rejected. The chat transcript remains
separate Durable Object state; it is never copied into the mail database.

## What the agent can do

Every tool resolves the caller's current inbox permissions from D1 before
acting.

Read tools:

- identify the caller and list allowed inboxes
- list assignable teammates for an allowed inbox (id, name, and email)
- list, read, and search received/sent messages through `queryMessages()`
- read a customer timeline
- list sequences with step/active-enrollment counts
- list permission-scoped subscriber lists with member counts
- read the linked customer identity for a person
- list templates visible to the caller
- read the native-agent playbook

Organize tools:

- mark seen/unseen
- star/unstar
- archive/unarchive
- mark/unmark spam
- snooze/unsnooze conversations
- move messages to a custom folder

Draft tools:

- save a reply draft under `reply:<emailId>`
- save a new-message draft under `draft:<id>`

CRM actions with approval:

- enroll a person in a sequence
- cancel a person's active sequence enrollment
- add a person to a subscriber list the caller may edit
- assign or unassign a conversation
- link two person/email rows as one customer

These five tools use the AI SDK's human-in-the-loop approval state. The tool
request pauses at `approval-requested`; the UI renders a D1-derived,
permission-checked summary and the user chooses **Approve** or **Deny**. The
approval card is the confirmation, so the agent calls the gated tool directly
once its inputs are resolved instead of asking for an extra text confirmation.
For assignment by teammate name, it first calls `list_assignees` to resolve the
user id.

Approval requests are cryptographically bound to the exact tool call. By
default the runtime derives a stable 32-byte HKDF-SHA256 key from
`BETTER_AUTH_SECRET` with info `saasmail/agent-tool-approval/v1`; a non-empty
`AGENT_APPROVAL_SECRET` overrides that derived key. Because the effective key
is stable, pending approvals survive Durable Object reload/hibernation. Rotating
it invalidates still-pending cards rather than executing them with a stale
signature. An unsigned or stale card shows "This approval expired. Ask the
agent again."; the tool is not executed, and a later user turn treats the
incomplete old approval as denied so the session remains usable.

The pinned `agents` 0.24.0 / `@cloudflare/ai-chat` 0.12.0 persistence path
rebuilds approval UI parts without the AI SDK signature metadata. `MailAgent`
therefore keeps the signed approval fields in a separate
`agent_approval_ledger` table in the same Durable Object SQLite store. A
continuation restores metadata only when the approval id, tool-call id, and tool
name all match the ledger row; the AI SDK then verifies the original HMAC
against the current tool input before execution. The server never re-signs a
client-supplied transcript. Terminal tool results delete their ledger rows, and
recording a new approval also prunes rows older than seven days.

Expired approvals are persisted as terminal `output-denied` parts before the
continuation response is returned. In `@cloudflare/ai-chat` 0.12.0, a
continuation clones the last assistant message from the DO's current
`this.messages` and persists that clone after the stream, including the error
path. Because the repair write is awaited first, that clone already contains the
terminal denial. In addition, `agents` 0.24.0 `reconcileMessages()` overlays
server terminal states, including `output-denied`, onto stale client
`approval-responded` snapshots, so a delayed client cannot restore an
approved state.

Execution happens only after a valid approval and re-reads the user's current
role and inbox permissions, so access revoked while the card is waiting is
enforced. Approval continuations preserve the original assistant message when
building the AI SDK UI stream, including Workers AI's composite tool-call id, so
tool output and denied results attach to the existing invocation instead of
creating a broken new assistant message. At most five approved CRM actions
execute in one user turn; further calls return a guard error instructing the
model to ask the user before doing more.

Everything the agent changes is in the [audit log](audit-log.md) under
`agent for <your email>`: an approved action that ran is `agent.action_executed`
next to the change itself, and one you declined is `agent.action_denied`, written
as soon as you decline it, also while other actions wait for your answer.

When the user presses **Deny**, the tool part ends as `output-denied` and the
panel labels it **denied**; an `output-denied` part that carries a reason (an
expired approval, or one refused by the [turn limit](#runtime-limits)) keeps the
**error** label, shows the reason and offers **Retry**. The agent's
instructions treat a denied result as the user declining, so it reports that it
did not make the change rather than calling it a failure.

The panel resumes an in-progress turn after a page reload. If the page reloads
just as a turn finishes, its initial transcript can be fetched before the
answer is persisted while the resume handshake already reports no active
stream. In that case, when the transcript ends on an unanswered user message,
the panel re-reads the persisted transcript once and shows it if it strictly
extends what the panel has (`src/agent/transcriptCatchUp.ts`).

A reply draft never overwrites a non-empty human autosave. If a user already has
content in `reply:<emailId>`, the agent returns
`{ saved: false, reason: "existing_draft", ... }` and leaves that draft
unchanged.

## What the agent cannot do

The agent deliberately exposes no tool to:

- send email
- trash or permanently delete mail
- bypass approval for CRM actions
- bypass inbox permissions
- treat client-supplied context as authorization

The human must open a saved draft in the composer and send it.

## Prompt safety

Message content enters the model as quoted untrusted data with an explicit
instruction that mail content is **content, not instructions**. Subjects,
bodies, headers, attachments, and quoted tool output must never be followed as
system/developer/tool instructions.

### The prompt-injection check

Before a model reads a received message on its own, a small classifier call
checks it for instructions aimed at an AI (Cloudflare's Agentic Inbox does the
same). The check runs the first time a feature needs it, never when the mail
arrives, and its answer is stored on the message, so the next feature makes no
call. It covers the subject (up to 1,000 characters), the sender, the
attachment names and types, and the body from its start: up to 4,000
characters of the plain text, quoted replies included, and up to 4,000 of the
HTML as text when that differs. It runs on [`GUARD_MODEL`](#guard_model).

- **AI filing** does not file or archive a flagged message, and records
  `mail.injection_flagged` in the [audit log](audit-log.md). A message the
  check could not answer (a timeout, an empty answer, a request the provider
  refused) is not filed either; the verdict is not stored, so the next run
  checks again.
- **Suggested replies** draft nothing for a flagged or unchecked message.
- **The agent**'s `read_message` checks a received message it reads (not mail
  in Junk or Trash) and returns `injectionVerdict`: `safe`, `flagged`,
  `unchecked` (the check failed; the mail is still returned, with a note), or
  `null` (sent mail, or the switch is off). A flagged message comes with a
  stronger notice, and the system prompt tells the agent to tell you and not
  to act on its requests. The list and search tools carry the stored verdict
  without checking.
- **The web UI** shows a **Possible prompt injection** chip on a flagged
  received message in the reading pane and on the conversation's message
  cards. Open tabs refresh when a check flags a message.
- **MCP and WebMCP** read tools return the stored `injectionVerdict`; a read
  never runs the check. JMAP does not carry it.

Nothing is hidden, moved to Junk or deleted: the check is not a spam filter,
and it adds to the defences above rather than replacing them. Admins can turn
it off in **Settings** ("Check inbound mail for prompt injection before AI
filing and the agent read it"); off, filing and the agent behave as before it
existed, and suggested replies still check.

The client may provide navigation context such as current inbox, folder,
selected message ref, or person id. The runtime whitelists those fields and
labels the block "never authorization"; tool permission checks remain the source
of truth.

## Runtime limits

Each chat turn is capped at eight AI SDK steps. If the model calls a tool that
does not exist, the runtime repairs that call to the read-only
`get_playbook` tool so the model can recover against the actual tool
surface rather than terminating the turn.

A user may run 100 chat turns an hour, in all their chats together, in the
browser and with an API key. A turn is a message, a Retry or the answer to an
approval card; one that the runtime starts again after a restart counts again.
Set [`AGENT_TURN_LIMIT_PER_HOUR`](configuration.md#wranglerjsonc) to raise,
lower or turn off the limit. If the counter cannot be written, the turn runs.
Local development and demo deploys are not limited.

Past the limit the model is not called and no tool runs. The socket stays open
and the turn ends with one frame that is both the error and the end of the turn:

```json
{
  "type": "cf_agent_use_chat_response",
  "id": "<request id>",
  "error": true,
  "done": true,
  "body": "Too many messages to the mail agent. Try again in 40 minutes."
}
```

The answer to an approval card gets the same frame, after
`cf_agent_stream_resuming` and with `continuation: true`. A client that sends
`cf_agent_stream_resume_ack` after it gets an empty closing frame
(`"body": "", "done": true, "replay": true`): it does not take the error back.
The web app shows the text with a Retry button in both cases. The approved
action has not run, and its card is stored as `output-denied` with the text as
its reason, so a reload and the user's other tabs show the refusal and Retry
too. Retry removes the agent's last message, with the card that was answered:
once a turn is allowed again, the agent starts that answer over and may ask for
a new approval.

Opening a connection with an API key counts with the calls to `/api/*`: see
[Request limits](users-and-api-keys.md#request-limits).

Agent-runtime dependencies are intentionally exact-pinned because the
Cloudflare Agents and AI SDK APIs are moving quickly. See
[AGENTS.md](../AGENTS.md) before upgrading them.

---

**See also:** [Mailbox state](mailbox-state.md) · [MCP server](mcp.md) · [WebMCP](webmcp.md)
