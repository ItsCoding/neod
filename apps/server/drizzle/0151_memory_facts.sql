-- Memory: facts. No column here holds a byte of a fact's text or of a conversation: the text and the quote of a fact are sealed
-- in `sealed` with the key `memory/facts/<project>` of the secret store (`memory/facts/everywhere` for a fact without a
-- project), and the rows of an "Only facts" session that wait for their facts are sealed files. `hash` is an HMAC with that key.
-- `project_id` NULL: a fact of no project. Deleting a project row takes its facts with it.
-- `replaces`, `replaced_by`, `contradicts`: other facts. `ended_at`: since when it is no longer current.
-- `session_id`, `number`, `stored`, `device_id`: the row of a session it comes from (`stored` 0: the conversation is not kept);
-- `chat_id`, `message_id`: the message of an Assistant chat. No reference to either: a fact may outlive both.
-- `note_id`: its row in `assistant_memory`, when it is mirrored there.
CREATE TABLE IF NOT EXISTS `memory_fact` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`kind` text NOT NULL,
	`level` text NOT NULL,
	`state` text NOT NULL,
	`origin` text NOT NULL,
	`pinned` integer DEFAULT false NOT NULL,
	`sealed` blob NOT NULL,
	`hash` text NOT NULL,
	`happened_at` integer NOT NULL,
	`ended_at` integer,
	`replaces` text,
	`replaced_by` text,
	`contradicts` text,
	`session_id` text,
	`number` integer,
	`stored` integer,
	`device_id` text,
	`chat_id` text,
	`message_id` text,
	`note_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_project_hash_idx` ON `memory_fact` (`project_id`, `hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_happened_idx` ON `memory_fact` (`happened_at`, `id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_session_idx` ON `memory_fact` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_device_idx` ON `memory_fact` (`device_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_chat_idx` ON `memory_fact` (`chat_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_fact_note_unique` ON `memory_fact` (`note_id`);
--> statement-breakpoint
-- How far a stored session was drawn (`upto`: the last row number), and when it is tried again. `interactive` 0: no person
-- typed in it.
CREATE TABLE IF NOT EXISTS `memory_draw` (
	`session_id` text PRIMARY KEY NOT NULL REFERENCES `memory_session`(`id`) ON DELETE cascade,
	`upto` integer DEFAULT 0 NOT NULL,
	`interactive` integer DEFAULT true NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer
);
--> statement-breakpoint
-- A session of an "Only facts" folder whose rows wait in a sealed file for their facts. `rows` 0: drawn or dropped.
CREATE TABLE IF NOT EXISTS `memory_pending` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`device_id` text NOT NULL,
	`external_id` text NOT NULL,
	`interactive` integer DEFAULT true NOT NULL,
	`rows` integer DEFAULT 0 NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`first_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_pending_project_external_device_unique` ON `memory_pending` (`project_id`, `external_id`, `device_id`);
--> statement-breakpoint
-- The ids of rows already taken, so that a second delivery is known after the file is gone.
CREATE TABLE IF NOT EXISTS `memory_pending_seen` (
	`pending_id` text NOT NULL REFERENCES `memory_pending`(`id`) ON DELETE cascade,
	`uuid` text NOT NULL,
	PRIMARY KEY(`pending_id`, `uuid`)
);
--> statement-breakpoint
-- How far an Assistant chat was drawn: the time of its last drawn message.
CREATE TABLE IF NOT EXISTS `memory_chat_draw` (
	`chat_id` text PRIMARY KEY NOT NULL REFERENCES `assistant_chat`(`id`) ON DELETE cascade,
	`upto_at` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer
);
