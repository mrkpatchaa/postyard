[Postyard](../README.md) › [Docs](README.md) › **Sending controls**

# Sending controls

Three ways to stop outbound mail when something goes wrong: a rule
auto-replying in a loop, an agent with a bad prompt, a leaked API key.

| Control                  | Who sets it             | What it stops                                                    |
| ------------------------ | ----------------------- | ---------------------------------------------------------------- |
| Pause outbound sending   | An admin, at run time   | Every message; all but forwards are held, not lost               |
| `MCP_SEND_ENABLED=false` | The deployer, at deploy | The MCP tools that send mail, for every connected agent at once  |
| Daily send limits        | An admin, at run time   | One person's messages through one channel, past a number per day |

## Pause outbound sending

**Settings → Sending controls → Pause sending** (admins). While sending is paused:

- Every send is still accepted and recorded. The composer, the API, MCP, JMAP,
  rules, sequences, campaigns and list subscription confirmations go on as
  before; the message shows in Sent as **retrying** and waits in the outbox.
  Nothing is refused, except a mailbox reply (below).
- No provider is called. The hourly outbox run does nothing (one already
  running stops within seconds), and a manual **Retry** in the outbox keeps the
  message waiting without using up one of its attempts. A held message can be
  canceled from the outbox right away.
- A delayed JMAP send (`FUTURERELEASE`) stays scheduled, and can still be
  canceled.
- Answers say so: the send routes and MCP tools answer `"status": "retrying"`
  with `"paused": true`, and `GET /api/outbox/count` gives `"paused": true` and
  `held`, the number of messages waiting.
- Two sends are not held, because they have no outbox entry to wait in: inbox
  forwarding is skipped (the message itself is still in the inbox), and a
  campaign test send answers `sent: false`.
- A reply from an inbox mapped to Gmail or Outlook is refused, not held: it
  answers `409` with `MAILBOX_SEND_NOT_HELD` and nothing is sent or stored (see
  [Gmail integration](gmail.md#send-controls-and-idempotency)).
- Admins see a banner on every page with who paused and since when, and a
  **Resume** button. Everybody sees "Sending is paused; your message will be
  queued" above the Send button.

**Resume** starts delivering what was held straight away, through the queue:
50 messages per queue message, one after the other, then the delayed JMAP sends
that came due. A message accepted in the last minute before the resume goes
once its minute is up (the outbox gives every new message a minute before a
retry may claim it). Each held message is tried once this way; one that fails
then is retried by the hourly outbox run, like any other.

An API key can pause sending but cannot resume it or change a limit: that takes
a signed-in admin (`403` with `code: "SESSION_REQUIRED"`), so a leaked key
cannot undo the controls. The audit log records `sending.paused` and
`sending.resumed` with who did it.

## Agents: `MCP_SEND_ENABLED`

Set `"MCP_SEND_ENABLED": "false"` in `wrangler.jsonc` and deploy, and every
connected agent loses the ability to send at once. `send_email`, `reply_email`,
`send_template` and `enroll_sequence` stay listed but refuse with:

```
MCP_SEND_DISABLED: Sending through MCP is disabled on this server by its administrator.
```

`whoami` reports `"sendEnabled": false`, so a client can know before trying. A
token without the `email:send` scope still gets the scope error first. Reading
tools are unaffected. Unset (or any other value), sending is on.

## Daily send limits

**Settings → Sending controls → Daily send limits** (admins), or
`PATCH /api/admin/settings` with `dailySendLimits`. A limit is the number of
messages one person may send in a UTC day through one channel:

| Channel | What counts                                                  | Default   |
| ------- | ------------------------------------------------------------ | --------- |
| `web`   | The composer, replies and the chat quick reply               | Unlimited |
| `api`   | The HTTP send routes called with an `sk_…` API key           | Unlimited |
| `mcp`   | `send_email`, `reply_email` and `send_template`              | 200       |
| `jmap`  | `EmailSubmission/set` (a delayed send counts when submitted) | Unlimited |

Blank (`null`) is unlimited and never touches the counters. `0` blocks the
channel.

What is not counted: campaigns and sequences (they have
`PROVIDER_DAILY_SEND_LIMIT` and their own ledgers), enrolling into a sequence,
rule auto-replies, the native agent, the outbox's retries, and a replayed
request with the same [idempotency key](users-and-api-keys.md#retrying-a-send-safely).
A send that is refused (no access to the inbox, a missing template, an invalid
message) gives its slot back.

The count and the check are one statement, so two sends racing at the limit
cannot both get under it. Over the limit:

| Surface | Answer                                                                                                |
| ------- | ----------------------------------------------------------------------------------------------------- |
| HTTP    | `429` with `{ "error", "code": "DAILY_SEND_LIMIT_REACHED", "retryAfter" }` and a `Retry-After` header |
| MCP     | A tool error: `DAILY_SEND_LIMIT_REACHED: Daily send limit reached: 200 messages a day through mcp. …` |
| JMAP    | `notCreated` with `forbiddenToSend` and the same description                                          |

`Retry-After` is the number of seconds to the next UTC midnight, when the
counts start again. The first refusal of a day records `send.limit_reached` in
the audit log, once per person and channel.

**Settings → Sending controls** lists today's counts, busiest first
(`GET /api/admin/send-usage?day=YYYY-MM-DD`). Counts are kept for a week.

## What Send checks in a new message

**Send** and ⌘/Ctrl + Enter say what is missing and put the cursor there: a
recipient, an address that does not look right (a CC address still being typed
counts), a message (spaces alone do not
count, an image does), or attachments over 25 MB. Without a subject, they ask
first. Someone without an inbox cannot send. The server still checks every
message itself.

**Close** keeps the text as a draft and says "Draft saved." once the server has
it. If only the browser tab could keep it, the message says that instead; if
nothing could, the composer stays open. A new message that a link or a button
filled in, and in which nobody wrote anything, leaves no draft; one that the
assistant prepared does. In the Outlook layout, Escape, another conversation, a
folder, a search and the links to other pages close a new message as **Close**
does, and the browser's Back says where the text is. **Discard draft** deletes the draft, and keeps the text when
the server could not do so.

A quick message in a chat conversation where nothing was received yet goes on
from the last message that went out: to its people
([inboxes.md](inboxes.md#writing-again-before-an-answer)), as "Re: " and its
subject.

**Open in full compose** moves a chat reply, with its files, to the full
editor. It is still a reply to the same message, so its **To** and subject are
fixed there. From then on it is a draft: closing the editor leaves it in
**Drafts**, and the conversation shows it as one line above the reply box, with
**Open**.

## Text that is not sent yet

A failed send or a dropped connection does not lose what you wrote. In every
layout:

- What you type is saved as a draft on the server about a second and a half
  after you stop typing, one save at a time, so the newest text is the one that
  stays. Until the server confirms it, a copy is kept in the browser tab. It
  comes back when you open that message or reply again, also after a reload,
  and it wins over the draft on the server. An address typed in To or Cc counts
  as text, also before you write the message. A saved reply comes back with
  exactly the people it was saved with: when you removed everyone from Cc, it
  opens with an empty Cc, with **Reply all** too.
- The chat quick reply keeps its text in the tab too, per conversation. It is
  not saved as a server draft while you type.
- If a send fails, the message opens again with everything you wrote. A quick
  reply goes back in its box when the box is empty and still on screen.
  Otherwise it is a draft, and a notice says so.
- A quick reply that goes back in its box, after **Undo** or a failed send,
  still answers the message it was written for, with the same recipients, also
  when newer mail has arrived. The line above the box then says "Replying to an
  earlier message from" and the sender. Text that was never sent answers the
  newest message; that line always shows who the reply goes to and the subject.
- Each text has a draft of its own, and no text takes the place of another. A
  second message or reply gets a new draft, listed in **Drafts**. A send or a
  discard deletes only the draft of its own text.
- When the same draft is open in two tabs or on two devices, the second text to
  be saved becomes a draft of its own, and a notice says so. Nothing is
  overwritten. The same goes for a text whose draft was sent or discarded
  somewhere else.
- When the server accepts a message, it deletes the draft that it was written in
  in the same step. A message that went out is never a draft in another tab,
  also when the answer to the send was lost.
- If the page is reloaded between Send and the answer, the message comes back
  with "This message may have been sent. Check Sent before you send it again."
  It keeps its [idempotency key](users-and-api-keys.md#retrying-a-send-safely),
  so sending it again unchanged cannot send it twice, and a changed text is
  refused the first time if the earlier one went out. Several messages that
  were on their way are a draft each, with the same warning and a key each.
  **Drafts** also lists what only this browser tab has.

The copy belongs to the tab and to the signed-in user. It goes when the tab is
closed or when you sign out there; other tabs do not see it. When you sign out,
or another account signs in, in another tab, the copy stays: only you see it,
once you sign in again in this tab. A message goes out, and a draft is saved or
deleted, only while the person who wrote it is signed in: the server checks it
with each request. A message that waits for **Undo** at that moment is not sent
and is kept with the rest. Attachments are
not in the copy: after a reload, add them again. When the browser blocks storage, or
the text is too large for it (a big embedded image), there is no copy and only
the server draft remains.

## API

| Route                       | What it does                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/settings`   | `outboundPaused`, `outboundPause` (`since`, `byLabel`), `dailySendLimits`, `brandName`                                                   |
| `PATCH /api/admin/settings` | Takes `outboundPaused: boolean` and `dailySendLimits: { web, api, mcp, jmap }` (any of them); resuming and limits need a signed-in admin |
| `GET /api/admin/send-usage` | Today's counts per channel and person, at most 20                                                                                        |
| `GET /api/config`           | `outboundPaused` (whether only), for the web app; no sign-in needed                                                                      |
| `GET /api/outbox/count`     | `pending`, `held` and `paused`                                                                                                           |

---

**See also:** [Configuration](configuration.md) · [MCP server](mcp.md) · [JMAP](jmap.md) · [Audit log](audit-log.md)
