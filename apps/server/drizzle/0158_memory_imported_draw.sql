-- Memory: facts drawn from the notes imported from claude-mem (0157). No column holds a byte of a note or of a fact.
-- `memory_imported_draw`: the imported notes a model has read, so that none is read twice. A row goes with its note.
-- `memory_imported_fact`: the note each such fact came from, so that the fact goes when its note does. No reference to the
-- note: the row must outlive it until the fact is deleted. It goes with its fact.
CREATE TABLE IF NOT EXISTS `memory_imported_draw` (
	`imported_id` text PRIMARY KEY NOT NULL REFERENCES `memory_imported`(`id`) ON DELETE cascade,
	`drawn_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_imported_fact` (
	`fact_id` text PRIMARY KEY NOT NULL REFERENCES `memory_fact`(`id`) ON DELETE cascade,
	`imported_id` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_imported_fact_imported_idx` ON `memory_imported_fact` (`imported_id`);
