CREATE TABLE `case_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`case_id` text NOT NULL,
	`type` text NOT NULL,
	`from_value` text,
	`to_value` text,
	`origin` text NOT NULL,
	`actor_user_id` text,
	`message_kind` text,
	`message_id` text,
	`dedupe_key` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`case_id`) REFERENCES `cases`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `case_events_case_idx` ON `case_events` (`case_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `case_events_dedupe_unique` ON `case_events` (`dedupe_key`);--> statement-breakpoint
CREATE TABLE `case_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`case_id` text NOT NULL,
	`message_kind` text NOT NULL,
	`message_id` text NOT NULL,
	`origin` text NOT NULL,
	`message_at` integer NOT NULL,
	`actor_user_id` text,
	`status_after_send` text,
	`revision_seen` integer,
	`settled_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`case_id`) REFERENCES `cases`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `case_messages_message_unique` ON `case_messages` (`message_kind`,`message_id`);--> statement-breakpoint
CREATE INDEX `case_messages_case_idx` ON `case_messages` (`case_id`,`message_at`);--> statement-breakpoint
CREATE TABLE `case_pending` (
	`email_id` text PRIMARY KEY NOT NULL,
	`tries` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`email_id`) REFERENCES `emails`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `cases` (
	`id` text PRIMARY KEY NOT NULL,
	`inbox` text NOT NULL,
	`status` text NOT NULL,
	`status_changed_at` integer NOT NULL,
	`assigned_user_id` text,
	`assigned_at` integer,
	`snoozed_until` integer,
	`revision` integer DEFAULT 1 NOT NULL,
	`status_reply_id` integer,
	`last_message_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`assigned_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `cases_inbox_status_idx` ON `cases` (`inbox`,`status`,`status_changed_at`);--> statement-breakpoint
CREATE INDEX `cases_assigned_status_idx` ON `cases` (`assigned_user_id`,`status`);--> statement-breakpoint
ALTER TABLE `sender_identities` ADD `cases_since` integer;