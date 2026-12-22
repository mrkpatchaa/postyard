-- A case message goes with its message (docs/cases.md). Mail is deleted in
-- many places (one message, a person, a blocked sender, a test inbox, a JMAP
-- client), so the rule lives here and not in each of them.
CREATE TRIGGER case_messages_received_deleted
AFTER DELETE ON emails
BEGIN
  DELETE FROM case_messages
  WHERE message_kind = 'received' AND message_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER case_messages_sent_deleted
AFTER DELETE ON sent_emails
BEGIN
  DELETE FROM case_messages
  WHERE message_kind = 'sent' AND message_id = OLD.id;
END;
--> statement-breakpoint
-- A case left without messages is deleted, and its events with it. One that
-- lost its newest message shows the time of the newest it still has.
CREATE TRIGGER cases_last_message_deleted
AFTER DELETE ON case_messages
BEGIN
  DELETE FROM cases
  WHERE id = OLD.case_id
    AND NOT EXISTS (SELECT 1 FROM case_messages WHERE case_id = OLD.case_id);
  UPDATE cases
  SET last_message_at =
    (SELECT MAX(message_at) FROM case_messages WHERE case_id = OLD.case_id)
  WHERE id = OLD.case_id AND last_message_at = OLD.message_at;
END;
