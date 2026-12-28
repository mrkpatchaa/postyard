-- The provider's own id of an accepted sequence step. A `bookkeeping_pending`
-- row keeps it, so that the hourly run, which records the step when that failed
-- at the time, gives the Sent row the id that delivery events name.
-- Written as a `--custom` migration because `outbox_emails` is not exported
-- from worker/src/db/index.ts (see 0053). Add-column only, no backfill.
ALTER TABLE `outbox_emails` ADD `provider_message_id` text;
