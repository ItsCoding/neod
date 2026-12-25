-- neod (the database). The owner's leave for one conversation of the Assistant to use one app, and what it asked that app.
-- No reference to the address or the session: the record stays when they go, and whether a leave runs is asked every time.
CREATE TABLE IF NOT EXISTS `app_assistant_access` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`session_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`name` text NOT NULL,
	`host` text NOT NULL,
	`upstream` text NOT NULL,
	`passkey` integer NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `app_assistant_request` (
	`id` integer PRIMARY KEY NOT NULL,
	`access_id` text NOT NULL REFERENCES `app_assistant_access` (`id`) ON DELETE CASCADE,
	`at` integer NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`status` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_assistant_request_access_idx` ON `app_assistant_request` (`access_id`);
--> statement-breakpoint
-- A third holder of a grant, for the one request the Assistant makes with a leave. SQLite has no `ADD COLUMN IF NOT EXISTS`:
-- the journal runs this file once, in one transaction with its record.
ALTER TABLE `app_grant` ADD COLUMN `assistant_access_id` text REFERENCES `app_assistant_access` (`id`) ON DELETE CASCADE;
