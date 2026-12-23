[Postyard](../README.md) › [Docs](README.md) › **Support cases**

# Support cases

A support team needs to see what it still owes its customers, and who owes
it. A conversation cannot say that: in an inbox grouped by customer it is
everything that customer ever wrote, so two problems share one owner and
nothing is ever finished.

An admin can turn on **cases** for an inbox. From then on each new customer
request there is a case, with its own status, owner, snooze and history. The
customer's timeline stays as it is. An inbox without cases does not change at
all.

Cases are worked on the **Cases** page of the web app, or through the API
(`/api/cases`, below).

## In the web app

- **Inboxes** (admins): each inbox has a **Support cases** switch. Turning it
  on first says how many conversations lose their owner and how many snoozed
  ones come back, and asks to confirm.
- **Cases**, in the sidebar once an inbox you can read uses cases: pick an
  inbox (or all of them), then a view: Open, Mine, Unassigned, Waiting,
  Snoozed or Done, each with its count. A case shows its messages and its
  history in one timeline, and the customer's other cases underneath.
  Opening a case marks its mail read.
- On a case: **Reply**, **Resolve** or **Reopen**, choose an owner, snooze or
  wake. A message that is about something else can be moved to a case of its
  own from its card.
- **Send** on a reply sets the case to Waiting. The arrow next to it offers
  **Send and resolve** and **Send and keep open**. A reply written in the
  Mail page to a message in a case sets the case to Waiting too, without the
  choice.
- In the Mail page a message in a case carries a **Case** label with its
  status, which opens the case. Received mail of a cases inbox that is in no
  case offers **Start a case** instead. For such an inbox the Assigned and
  Snoozed folders are not listed, and a message offers neither Assign nor
  Snooze: owner and snooze belong to the case.

## Turning cases on and off

`PATCH /api/admin/inboxes/{email}` with `casesEnabled: true`, as an admin.

- Mail received **from then on** gets a case. Older mail gets none by itself;
  a teammate can [start a case](#starting-a-case-by-hand) for a message that
  still needs an answer.
- The inbox's conversation owners and snoozes are cleared, as when its
  conversation mode changes: from now on the case holds the only owner and
  snooze. Snoozed mail comes back to the inbox. To show the numbers before
  asking, `GET /api/admin/inboxes/{email}/conversation-state` returns how
  many conversations have an owner and how many are snoozed.
- A [test inbox](inboxes.md#test-inboxes) cannot use cases, and an inbox that
  uses them cannot become a test inbox: both answer `409`.

`casesEnabled: false` turns them off. Every case is kept, hidden: the case
routes answer `404` for the inbox, and owner and snooze go back to
conversations. Turning cases on again shows the cases again; mail received in
between has no case.

Cases work with every mail source (Cloudflare, Gmail, Outlook) and both
conversation modes.

## Statuses

| Status  | Meaning                     |
| ------- | --------------------------- |
| Open    | The team owes the next step |
| Waiting | The customer owes an answer |
| Done    | Resolved                    |

| What happens                                               | Status                                | Owner                       | Snooze                         |
| ---------------------------------------------------------- | ------------------------------------- | --------------------------- | ------------------------------ |
| New customer mail that answers no known case               | New case, Open                        | None, unless a rule assigns | None, unless a rule snoozes    |
| Customer mail in an existing case                          | Open (reopens Done, whatever its age) | Kept                        | Cleared, unless a rule snoozes |
| A teammate's reply is delivered                            | Waiting, or what the sender chose     | Kept                        | Kept; cleared if Done          |
| A reply queued, retrying, paused, scheduled or failed      | No change                             | No change                   | No change                      |
| A rule's auto-reply, an out-of-office, a bounce            | No change                             | No change                   | No change                      |
| Junk, imported mail, mail from before cases were on        | No case                               |                             |                                |
| Assign or unassign                                         | No change                             | Changed                     | No change                      |
| Snooze (an Open or Waiting case only)                      | No change                             | No change                   | Set                            |
| Resolve or reopen by hand                                  | Done or Open                          | Kept                        | Cleared                        |
| The last customer message outside Junk is filed as junk    | Done                                  | Kept                        | Cleared                        |
| A message of a case resolved that way is taken out of Junk | What it was                           | Kept                        |                                |

Read, star, archive, folders and trash never touch a case, and a case never
touches them.

A snooze is a time compared with now: nothing runs when it ends. A case whose
owner can no longer open the inbox reads as unassigned, worked out at each
read.

Every case has a **revision**, which goes up with each customer message, each
status set by hand and each separation. It lets a change say what its author
had seen (see [Replies](#replies) and the `revision` field of the API).

## Which case a message joins

A received message joins the case of the nearest message it cites
(`In-Reply-To`, then `References` from the last back, the nearest 20) that is
in a case of the same inbox. Only Message-IDs are compared: never the customer, the
subject or the conversation. So linking addresses to a customer, changing the
inbox's conversation mode or importing older mail cannot move a case.

- Mail that cites nothing known opens a new case. A customer who writes a new
  message about the same problem gets a second case; reading a case also
  returns the customer's other cases that are not resolved.
- A colleague of the customer who answers on the thread lands in the same
  case.
- Mail sent to two inboxes with cases makes one case in each.
- A message the team sends first opens no case; the customer's answer does.

**Automatic answers** join the case they cite without changing it, and open
none: `Auto-Submitted: auto-replied`, an empty `Return-Path`, a
`multipart/report`, `X-Autoreply` or `X-Autorespond`, and mail from
`mailer-daemon` or `postmaster`. Anything else opens a case, list mail and
`no-reply@` senders included: a contact form or a Google Group in front of
the inbox must not lose requests. Use a [rule](automations.md) that marks
mail as spam, or the blocklist, for noise.

**Junk** gets no case: mail over the inbox's spam threshold, and mail a rule
files as junk. A junk mark made later changes the case as the table above
says, in the same write as the mark, and only for a customer message that
really changes sides: a mail client that archives a message says "not junk"
with it, and that changes no case. Taking out of Junk a message that never
got a case opens one, if the message was received since cases were turned on
and was not brought in by an import. When many leave Junk at once, the
oldest 25 get their case at once and the hourly job decides the rest, about
25 a run, oldest first. A call that marks more than about 400 messages writes
them in lots; each lot changes its messages and their cases together.

**A failure never loses a request.** A message of an inbox with cases is
stored with a note that its case is still to be decided, removed with the
decision. The hourly job decides what a crash left behind, about 25 messages
a run, oldest first, and logs each message it puts in a case. Mail the
inbox's junk policy would have filed, and could not, is not junk: it gets
its case like any other. A rule's `assign` or `snooze` that ran while a
message had no case yet is not lost. If the case is decided right after the
rules, it gets them at once, as it would from the rule. Otherwise they are
kept with that note and go to the case the hourly job opens for the message:
the owner if they can still open the inbox, the snooze if its time has not
passed. The case's history shows both as the rule's. A message the hourly
job joins to an existing case brings neither, and neither does one that was
filed as junk in between.

A message that answers one still waiting for its case is not decided first:
the waiting one gets its case, then the answer joins it. Mail joins the case
of the nearest message it cites, so a waiting message comes first when it is
nearer than any cited message that has a case. That goes three messages
back. An answer at the end of a longer chain of waiting mail waits with it
for the hourly job, and so does one that still cites a waiting message after
the first was decided. A message the hourly job has failed to decide three
times stops waiting for the one it answers and is decided alone, so mail
that cannot be decided never keeps other mail without a case.

## Replies

A reply sent from the case's inbox joins the case of the message it answers,
or of the message it cites (JMAP, and mail written in Gmail or Outlook and
mirrored by the sync). A reply sent from another address joins none.
Campaigns, sequences and template sends never join a case.

| Sent through                              | Sets, once delivered          |
| ----------------------------------------- | ----------------------------- |
| The web app, JMAP, the mailbox's own Sent | Waiting                       |
| An API key, MCP, the agent                | Nothing, unless the call asks |
| A rule's auto-reply                       | Nothing, always               |

`POST /api/send/reply/{emailId}` and the MCP tool `reply_email` take an
optional `case: { status, revision }` to choose: `open`, `waiting` or `done`.
It is ignored for a message that is in no case.

The status is set when the reply is **really delivered**, whichever path
sends it (at once, from the outbox after a retry, a pause or a schedule), and
only if both hold:

- the case's revision is still the one its sender saw: no customer mail, no
  status set by hand and no separation since. A caller gives it in
  `case.revision`; without one, it is the revision when the reply was
  accepted;
- no reply accepted later has set the status already. Replies count in the
  order they were accepted, or written in the mailbox, not delivered.

So a delayed reply never hides newer customer mail. A reply that is refused
this way still joins the case, and the history says the status stayed.

Limits: a reply written in Gmail or Outlook joins a case only if what it
answers is already in one, and two replies accepted within the same second
count in the order they were stored.

## One owner, one snooze

In an inbox with cases, the case holds the only owner and snooze.

- The routes and tools that assign or snooze a conversation
  (`POST /api/messages/assign`, `POST /api/messages/snooze`, the MCP and
  agent tools, a rule's `assign` and `snooze`) act on the case of each
  message they are given. A message that is in no case answers `409` with
  `code: "MESSAGE_HAS_NO_CASE"` and nothing is changed, for any message of
  the call. If the inbox started using cases while the call was running, it
  answers `409` with `code: "INBOX_USES_CASES"` and that inbox's
  conversations are left alone: ask again. The MCP tool `set_message_state`
  checks its snooze before it writes its other fields: a snooze it would
  refuse (mail in no case, a resolved case, a junk mark for a case's mail in
  the same call) is refused first and nothing is written. If someone else
  resolves the case in between, the snooze is refused after the other fields
  were written. A case resolved in the very instant of the snooze, after
  that check too, is simply not snoozed.
- `PATCH /api/mail-state` with `snoozedUntil` answers `409` with
  `code: "INBOX_USES_CASES"` for a row with mail in such an inbox: a row is a
  customer, not a request. The same answer when the inbox started using
  cases while the call was running and nothing had been saved.
- A rule's `assign` sets the owner only when the mail it runs on opened the
  case, or when the case has no owner (an owner who can no longer open the
  inbox counts as none). Otherwise "assign to Ana" would take the case back
  from Bob at every answer of the customer. A rule's `snooze`
  applies to each mail it runs on, and passes over a resolved case.
- A resolved case cannot be snoozed.

## Starting a case by hand

`POST /api/cases` with `messages` (message refs, at most 100, of one inbox):

- **Messages of one case** move to a new Open case without an owner. At least
  one must be received, and a received message must stay in the first case.
  Mail that cites a moved message follows it, also when it arrives while
  the message is being moved. If the first case was Open only because a
  moved message had reopened it, and nothing was done to it since (a reply
  that stays, a status set by hand or by a junk mark), it goes back to the
  status it had. A resolution that a junk mark had made counts only while
  the customer mail that stays is in Junk: the case is then resolved again,
  also when it was Open only for mail taken out of Junk, and taking its
  mail out of Junk later puts it back to what it was before the mark. If
  that mail has left Junk meanwhile, the case goes back there at once. A
  junk mark on the mail that stays, made while the messages are being
  moved, refuses the move (`409`). The history lines stay where they were
  written; the first case gets a line that names the new one.
- **Received messages that are in no case** get one: how a team brings in
  mail from before cases were turned on. Not for a message in Junk: take it
  out first.

With `separate`, the request says which of the two it means and is refused
(`409 CASE_CHANGED`) when the messages are not as the caller saw them:
`false` only opens a case for messages that are in none, `true` only takes
messages out of a case. The web app always says which.

A new case is Open since its newest received message, so it takes its place
in the queue by how long that customer has waited. One email that raises two
problems cannot be split: a message is in one case.

An owner or a snooze set through a message (not through
`PATCH /api/cases/{id}`) goes to the case the message was in when the call
read it: if a teammate moves that message in the same moment, the first case
gets it.

## API

Session or API-key auth, as for the rest of `/api`. A case of an inbox the
caller cannot open, or of an inbox with cases off, answers `404` everywhere.
The OpenAPI document has every field.

| Route                             | What it does                                                                                                            |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `GET /api/cases`                  | One page (50) of a view: `inbox`, `view`, `cursor`. Without `inbox`, every inbox with cases that the caller can open    |
| `GET /api/cases/counts`           | The count of each view but `done`, per inbox with cases on. Also how a client learns which inboxes use cases            |
| `GET /api/cases/{id}`             | The case, its messages (as `GET /api/messages` returns them), its history and the customer's other unresolved cases     |
| `PATCH /api/cases/{id}`           | `status` (`open` or `done`), `assignedUserId`, `snoozedUntil`, and optionally `revision`                                |
| `POST /api/cases`                 | [Starts a case](#starting-a-case-by-hand)                                                                               |
| `GET /api/cases/by-message?refs=` | The case (id, status, owner) of up to 100 messages, for a label next to a message. Messages without a case are left out |

**Views.** `open` is the queue: Open cases that are not snoozed, longest wait
first. `mine` and `unassigned` are parts of it. `waiting`, `snoozed` and
`done` are ordered by when the status last changed, newest first; snoozing a
case does not move it. A snoozed case shows only under `snoozed`. `done` has
no count: it only grows, and counting it would read every resolved case.

**`PATCH`.** The fields asked for are written together or not at all. With
`revision`, the status changes only if that is still the case's revision;
otherwise `409` with `code: "CASE_CHANGED"`, so nobody resolves past mail
they have not seen. Asking for the status a case already has changes nothing
and is never refused for its `revision`: an owner or a snooze sent with it
is written. (A snooze of a resolved case answers `400` either way.)

**`POST`.** Messages of an inbox that has cases off answer `400`, as any
message that cannot start a case. A case that changes while the request is
being carried out (new mail, an owner, a snooze, a reply delivered) answers
`409` with `code: "CASE_CHANGED"`: read the case and ask again.

**One case** returns its newest 200 messages and 500 history lines, oldest
first, with junk and trash included, and up to 20 of the customer's other
unresolved cases. A history line has a type (`created`,
`customer_replied`, `replied`, `status_changed`, `assigned`, `snoozed`,
`unsnoozed`, `separated`), what changed, the origin (the customer, a rule,
the system, or the channel a teammate used: `web`, `api`, `mcp`, `jmap`,
`mailbox`, `agent`) and the teammate's id and name while their account
exists.

## Who can read what

| Data                              | No access to the inbox | Member of the inbox | Admin |
| --------------------------------- | ---------------------- | ------------------- | ----- |
| Cases, their messages and history | No                     | That inbox's        | All   |
| Whether an inbox has cases on     | No                     | Yes                 | Yes   |
| When cases were turned on         | No                     | No                  | Yes   |

API keys, MCP, JMAP and the agent act as their user, with the same limits.
Owning a case gives no extra access: an owner who loses the inbox loses the
case. "Other cases of this customer" lists only cases of inboxes the reader
can open. The history keeps a user id and an origin, never an API key's
prefix or a client's name.

## Audit log, backups and deleted mail

- Resolving, reopening, separating and starting a case are recorded as
  `case.resolved`, `case.reopened`, `case.separated` and `case.started`.
  Assigning and snoozing keep `mail.assigned`, `mail.unassigned`,
  `mail.snoozed` and `mail.unsnoozed`, with the case as their target. The
  setting is recorded with the inbox's other settings. See
  [Audit log](audit-log.md).
- Deleting a message removes it from its case, wherever it is deleted. A case
  left without messages is deleted with its history.
- [Backups](data.md) include cases. A full restore ends by removing case
  messages whose mail is not in the backup, and cases left without messages.
