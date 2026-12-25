-- Memory: notes and session summaries imported from claude-mem. A model wrote each of them, on a computer of the owner,
-- before neod saw them. Kept apart from the running notes because most have no conversation in neod. No column holds a byte
-- of what one says: kind apart, everything (title, text, files; asked, done, learned, next) is sealed in `sealed` with the
-- note key of the project, as in 0154. Deleting a project row takes them with it.
-- `external_session`: Claude Code's id of the session, '' when claude-mem did not know it; the conversation is found by it.
-- `import_key`: what it is known again by, from any computer. `type`: `note` or `summary`; `kind`: the note's kind.
-- `at`: its time in claude-mem.
CREATE TABLE IF NOT EXISTS `memory_imported` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`device_id` text NOT NULL,
	`external_session` text NOT NULL,
	`import_key` text NOT NULL,
	`type` text NOT NULL,
	`kind` text,
	`sealed` blob NOT NULL,
	`at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_imported_key_unique` ON `memory_imported` (`import_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_imported_project_idx` ON `memory_imported` (`project_id`, `at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_imported_session_idx` ON `memory_imported` (`device_id`, `external_session`);
