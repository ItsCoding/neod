-- Memory: a running note that took the place of an earlier one of the same computer and project, such as after a port or a
-- name changed. `note_id` is the earlier note, `by_id` a newer one; an earlier note may have several. Deleting either note
-- takes the row: while no newer one is there, the earlier holds again.
CREATE TABLE IF NOT EXISTS `memory_note_replaced` (
	`note_id` text NOT NULL REFERENCES `memory_running_note`(`id`) ON DELETE cascade,
	`by_id` text NOT NULL REFERENCES `memory_running_note`(`id`) ON DELETE cascade,
	PRIMARY KEY (`note_id`, `by_id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_note_replaced_by_idx` ON `memory_note_replaced` (`by_id`);
