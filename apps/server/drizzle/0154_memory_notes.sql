-- Memory: running notes, and the summary of a session. A model wrote each of them. No column holds a byte of one: kind apart,
-- everything a note says (title, text, files; asked, done, learned, next) is sealed in `sealed` with the key
-- `memory/notes/<project>` of the secret store. Deleting a session row or a project row takes them with it.
-- `made_by`: `computer` or `neod`. `note_id`: the id its maker gave it, taken once per computer.
-- `first_number`, `last_number`: rows of the session it is about; NULL when not known.
-- `agent`: the subagent whose run the note is of (NULL: the main conversation); one note for each.
-- (`memory_note`, of 0152, is the owner's own note on the timeline.)
CREATE TABLE IF NOT EXISTS `memory_running_note` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`session_id` text NOT NULL REFERENCES `memory_session`(`id`) ON DELETE cascade,
	`device_id` text NOT NULL,
	`made_by` text NOT NULL,
	`note_id` text NOT NULL,
	`agent` text,
	`kind` text NOT NULL,
	`sealed` blob NOT NULL,
	`first_number` integer,
	`last_number` integer,
	`at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_running_note_device_note_unique` ON `memory_running_note` (`device_id`, `note_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_running_note_session_agent_unique` ON `memory_running_note` (`session_id`, `agent`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_running_note_project_idx` ON `memory_running_note` (`project_id`, `at`);
--> statement-breakpoint
-- One per session, replaced when the session goes on.
CREATE TABLE IF NOT EXISTS `memory_running_summary` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`session_id` text NOT NULL REFERENCES `memory_session`(`id`) ON DELETE cascade,
	`device_id` text NOT NULL,
	`made_by` text NOT NULL,
	`note_id` text NOT NULL,
	`sealed` blob NOT NULL,
	`at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_running_summary_session_unique` ON `memory_running_summary` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_running_summary_project_idx` ON `memory_running_summary` (`project_id`, `at`);
