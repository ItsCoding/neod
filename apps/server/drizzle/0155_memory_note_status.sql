-- Memory: what a computer says of its running notes. Numbers and fixed words only, no column holds text of a conversation.
-- `memory_note_call`: one call of the computer's model; `id` is the computer's, taken once. `plan`: Claude Code showed limits
-- of a plan. `memory_note_pause`: why notes are paused or stopped there and since when; `until` NULL: until a later call is
-- answered; `project_id` NULL: of the whole computer. Deleting a computer row or a project row takes them with it.
CREATE TABLE IF NOT EXISTS `memory_note_call` (
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`id` text NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`at` integer NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`plan` integer NOT NULL,
	PRIMARY KEY (`device_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_note_call_at_idx` ON `memory_note_call` (`at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_note_pause` (
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`id` text NOT NULL,
	`project_id` text REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`why` text NOT NULL,
	`since` integer NOT NULL,
	`until` integer,
	PRIMARY KEY (`device_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_note_pause_since_idx` ON `memory_note_pause` (`since`);
