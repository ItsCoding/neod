-- Which page names what (mentions and live cards), for "Linked from" and the notes at a machine or stack. Made from the
-- content of the pages: both tables can be emptied at any time and are filled again after the next start. An older neod
-- does not know them.
CREATE TABLE IF NOT EXISTS `note_mention` (
	`note_id` text NOT NULL REFERENCES `note`(`id`) ON DELETE cascade,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	-- the line it stands in; empty for a card
	`snippet` text NOT NULL,
	PRIMARY KEY (`note_id`, `kind`, `ref`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `note_mention_ref_idx` ON `note_mention` (`kind`, `ref`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `note_mention_page` (
	`note_id` text PRIMARY KEY NOT NULL REFERENCES `note`(`id`) ON DELETE cascade,
	-- how far into the page's updates the rows above were made
	`seq` integer NOT NULL
);
