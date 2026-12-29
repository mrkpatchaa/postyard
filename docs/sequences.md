[Postyard](../README.md) › [Docs](README.md) › **Sequences**

# Email sequencing

![Drip sequences](screenshots/sequences.jpg)

Build multi-step drip campaigns. Enroll a contact into a sequence and Postyard sends templated emails on a schedule. Supports step skipping, delay overrides, custom variables, and automatic cancellation when the contact replies.

**Who can use and change a sequence.** Only an admin creates, edits or deletes
sequences; a member gets `403`. A member sees, and enrolls contacts in, the
sequences whose templates they may [all use](templates.md): a sequence with a
step on a template of another inbox is not listed for them and answers `404`,
also when that step is skipped. So does one with a step whose template was
deleted, and only an admin can repair it. To open one to a member, clear the template's
inbox or give the member that inbox. Members enroll from their own inboxes, and
see and cancel only the enrollments that send from those; the **Sequenced** filter
of the inbox counts only those too. When such an enrollment
belongs to a sequence they cannot open, they are told that the contact is
enrolled and can cancel it, but not the sequence's name, steps or variables.
An enrollment made before the sequence was edited is judged by its own
scheduled steps: on the page of a sequence they can open, it then shows without
progress, and the API returns no variables for it.
A sequence whose stored steps cannot be read is missing for everybody: left out
of the list, and `404` everywhere else.

**One active sequence per person.** A person is in one active sequence at a
time: enrolling them again answers `400` until the first one completes or is
cancelled, also when two calls arrive together. Addresses are matched without
regard to capitals, so `Bob@example.com` and `bob@example.com` are the same
person. A refused enrollment creates no contact.

**Every step needs its template.** Enrolling answers `400` when the template of
a step that would be sent does not exist. Postyard keeps who enrolled the
contact and which template each step stood for, and looks again before each
send. A step is not sent when its template was deleted, or when its name now
belongs to another template that the person who enrolled the contact may not
use. The step is then marked `failed`, the enrollment goes on with the next one,
and the reason is in the [audit log](audit-log.md) as `sequence.step_failed`.

**Enrollments made before this rule.** Up to 1.1.0 a member could enroll a
contact in a sequence on another inbox's template. The upgrade does not stop
such an enrollment: its remaining steps still send, as do those of every
enrollment made before Postyard kept who enrolled the contact. This query changes nothing
and lists the active ones:

```bash
wrangler d1 execute postyard-db --remote --command \
  "select distinct e.id, e.from_address, s.name, t.slug, t.from_address as template_inbox \
   from sequence_enrollments e \
   join sequence_emails m on m.enrollment_id = e.id \
     and m.status in ('pending', 'queued', 'retrying') \
   join email_templates t on t.slug = m.template_slug \
   left join sequences s on s.id = e.sequence_id \
   where e.status = 'active' and t.from_address is not null \
     and t.from_address <> e.from_address"
```

An enrollment an admin made across inboxes is listed too, so read each one
before you cancel it on the sequence's page.

Scheduling runs on an hourly cron trigger (`0 * * * *`) that
enqueues due steps onto a Cloudflare Queue; a consumer in the same worker sends
them (see [Architecture](architecture.md)). The same tick also processes the
retry outbox and polls connected [Gmail mailboxes](gmail.md).

**Each step goes out once.** A step is claimed in one database transaction
before it is sent, so two deliveries of the same queue message, or two at the
same moment, send one email. From then on the [outbox](email-providers.md#retries-and-duplicates)
has it: every try uses the same delivery key, and the Sent row, the step and the
enrollment are written together. If that write fails after the provider took the
message, the hourly run writes them and sends nothing. What can still go wrong:

- The Worker dies, or the database cannot be reached at all, after the provider
  took the message and before Postyard noted that. The step is then tried again
  after an hour. On Resend the delivery key stops the second email (for 24
  hours); Cloudflare, Postmark and Bavimail have no such key, so there the
  contact can get it twice.
- A step whose queue message is lost is queued again by a later hourly run,
  within a day. One that is still waiting after that is not sent by itself.

**Steps queued before the update.** Versions before migration `0108` wrote the
outbox row, the Sent row and the step one after the other, so a step they left
`queued` may have gone out. Such a step has no `queued_at`; this version writes
that time whenever it queues one. A queue message that is still on its way sends
the step as usual when it arrives for the first time. When the queue delivers it
again, or an hour after the step's time, the hourly run looks at what is
left, and sends nothing: a step with a Sent message is marked `sent`, one that
the outbox has is left to the outbox, and one without any record becomes
`unconfirmed`. The sequence's page says so at the enrollment, the
[audit log](audit-log.md) has `sequence.step_unconfirmed`, and the enrollment
goes on with the next step. Check with the contact or the provider's log before
you send it by hand.

The first step goes out at once. If it cannot be queued, the contact is still
enrolled, and the next hourly run sends it.

**An answer or a message from your team ends the enrollment**, for every contact
with that address, in whatever capitals it is stored. That includes a step that
waits for a retry: it is not sent, it shows as `cancelled`, and its row in the
Outbox as failed with the reason. The enrollment is checked again right before
each call to the provider, so only an email that is being handed over at that
moment still goes out. A [template send](templates.md) does not end an
enrollment.

**Retry** in the Outbox sends a failed step while its enrollment is active. Once
the enrollment is completed or cancelled it is refused with the reason (`409`):
no later answer could stop it. A last step that fails for good completes the
enrollment, so send that one by hand.

Cancellation on reply counts a reply typed **in Gmail** too, on an inbox mapped
to a connected Google mailbox: it is mirrored onto the timeline on the next
poll and cancels that person's active enrollments exactly as an inbound reply
does. Since the poll is hourly, a step due in that window can still
go out before the cancellation lands.

A customer's reply stops their sequences however it reaches Postyard: as
live mail, from a connected mailbox's history, or in an
[imported file](data.md#import-mail). It stops the enrollments that were running when
it was received, so old mail brought in later never stops a sequence the
contact was enrolled in afterwards. Two kinds of mail stop nothing: mail to a
[test inbox](inboxes.md#test-inboxes), and imported mail that carries no usable date (it is
stored as of the import, which says nothing about when it was written).

Every sequence step renders through the same engine as a one-off template send,
so the [template syntax](templates.md#template-syntax) and its parse rules apply
unchanged — a step whose template does not parse is marked `failed` rather than
sending something half-formed.

## Sequence provenance

Every new sequence send that produces a `sent_emails` row records both
`sequence_id` and `sequence_enrollment_id`. This applies to sent, retrying,
failed, and crash-repair rows. An initially suppressed sequence step still
creates no `sent_emails` row, matching the existing suppression behavior.

Historical provenance is best-effort. The migration backfills rows linked by
`sequence_emails.sent_email_id` and rows that still have a surviving
`outbox_emails.sequence_email_id` link. Older failed or suppressed history
with no durable backlink remains `NULL` by design.

---

**See also:** [Email templates](templates.md) · [Suppressions and unsubscribe](suppressions.md) · the `/use-postyard` Claude Code skill for enrolling contacts over the API
