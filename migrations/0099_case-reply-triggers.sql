-- A reply's effect on its case (docs/cases.md) is applied when the reply is
-- really sent, whichever path sends it: at once, from the outbox after a
-- retry, a pause or a schedule, or by a recovery. So the rule lives here and
-- not in each of them, and it applies with the status change itself.
--
-- A reply joins its case with `settled_at` empty. These two triggers settle
-- it once its `sent_emails` row says `sent`, and the third applies it.
CREATE TRIGGER case_reply_joined
AFTER INSERT ON case_messages
WHEN NEW.message_kind = 'sent' AND NEW.settled_at IS NULL
  AND EXISTS (
    SELECT 1 FROM sent_emails WHERE id = NEW.message_id AND status = 'sent')
BEGIN
  UPDATE case_messages
  SET settled_at = CAST(strftime('%s','now') AS INTEGER)
  WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER case_reply_sent
AFTER UPDATE OF status ON sent_emails
WHEN NEW.status = 'sent' AND OLD.status <> 'sent'
BEGIN
  UPDATE case_messages
  SET settled_at = CAST(strftime('%s','now') AS INTEGER),
      message_at = NEW.sent_at
  WHERE message_kind = 'sent' AND message_id = NEW.id
    AND settled_at IS NULL;
END;
--> statement-breakpoint
-- The reply sets the status it was sent with only if the case is as its
-- sender saw it (no customer mail, manual status change or separation
-- since) and no reply accepted later has set the status already. Either way
-- the history gets one line, which reads the case as it was.
--
-- "Accepted later" goes by `case_messages.created_at`, the time a reply was
-- accepted (for one written in the mailbox, the time it was written), then
-- by id. Not by id alone: a reply recorded long after it was made (a
-- recovery, a mailbox sync) has a high id and an old time. If the reply that
-- set the status is gone, ids decide.
CREATE TRIGGER case_reply_settled
AFTER UPDATE OF settled_at ON case_messages
WHEN NEW.message_kind = 'sent'
  AND OLD.settled_at IS NULL AND NEW.settled_at IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO case_events
    (case_id, type, from_value, to_value, origin, actor_user_id,
     message_kind, message_id, dedupe_key, created_at)
  SELECT c.id, 'replied', c.status,
    CASE WHEN NEW.status_after_send IS NOT NULL
          AND c.revision = NEW.revision_seen
          AND (c.status_reply_id IS NULL OR COALESCE(
            (SELECT holder.created_at < NEW.created_at
               OR (holder.created_at = NEW.created_at AND holder.id < NEW.id)
             FROM case_messages holder WHERE holder.id = c.status_reply_id),
            c.status_reply_id < NEW.id))
         THEN NEW.status_after_send ELSE c.status END,
    NEW.origin, NEW.actor_user_id, 'sent', NEW.message_id,
    'replied:' || NEW.message_id, NEW.settled_at
  FROM cases c WHERE c.id = NEW.case_id;
  INSERT OR IGNORE INTO case_events
    (case_id, type, from_value, origin, actor_user_id, message_kind,
     message_id, dedupe_key, created_at)
  SELECT c.id, 'unsnoozed', CAST(c.snoozed_until AS TEXT), NEW.origin,
    NEW.actor_user_id, 'sent', NEW.message_id,
    'unsnoozed:' || NEW.message_id, NEW.settled_at
  FROM cases c
  WHERE c.id = NEW.case_id
    AND NEW.status_after_send = 'done'
    AND c.snoozed_until > NEW.settled_at
    AND c.revision = NEW.revision_seen
    AND (c.status_reply_id IS NULL OR COALESCE(
      (SELECT holder.created_at < NEW.created_at
         OR (holder.created_at = NEW.created_at AND holder.id < NEW.id)
       FROM case_messages holder WHERE holder.id = c.status_reply_id),
      c.status_reply_id < NEW.id));
  UPDATE cases SET
    status = NEW.status_after_send,
    status_changed_at = CASE
      WHEN status = NEW.status_after_send THEN status_changed_at
      ELSE NEW.settled_at END,
    status_reply_id = NEW.id,
    snoozed_until = CASE
      WHEN NEW.status_after_send = 'done' THEN NULL ELSE snoozed_until END,
    updated_at = NEW.settled_at
  WHERE id = NEW.case_id
    AND NEW.status_after_send IS NOT NULL
    AND revision = NEW.revision_seen
    AND (status_reply_id IS NULL OR COALESCE(
      (SELECT holder.created_at < NEW.created_at
         OR (holder.created_at = NEW.created_at AND holder.id < NEW.id)
       FROM case_messages holder WHERE holder.id = cases.status_reply_id),
      status_reply_id < NEW.id));
  UPDATE cases
  SET last_message_at = MAX(last_message_at, NEW.message_at)
  WHERE id = NEW.case_id;
END;
