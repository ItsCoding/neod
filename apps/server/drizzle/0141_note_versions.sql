-- Kept versions of Notes pages (neo-notes-upgrade). Versions are a copy of their own: compaction deletes old Yjs updates.
-- An older neod does not know these tables; deleting a page for good takes its rows along (cascade).
CREATE TABLE IF NOT EXISTS `note_version` (
	`id` text PRIMARY KEY NOT NULL,
	`note_id` text NOT NULL REFERENCES `note`(`id`) ON DELETE cascade,
	`at` integer NOT NULL,
	-- when the copy was taken (the content was about to be replaced): what thinning goes by
	`kept_at` integer NOT NULL,
	`device` text NOT NULL DEFAULT '',
	`reason` text NOT NULL,
	`name` text,
	-- when its name was taken away: from then thinning leaves it as long as a new one
	`unnamed_at` integer,
	`content` blob NOT NULL,
	`sha256` text NOT NULL,
	`size` integer NOT NULL,
	`file_ids` text NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `note_version_note_idx` ON `note_version` (`note_id`, `at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `note_last_edit` (
	`note_id` text PRIMARY KEY NOT NULL REFERENCES `note`(`id`) ON DELETE cascade,
	`device` text NOT NULL,
	-- when the content was changed: the page's own `updated_at` also moves on a rename
	`at` integer NOT NULL
);
--> statement-breakpoint
-- Versions that were removed on purpose (thinned): only for these is the copy in the Notes storage removed.
CREATE TABLE IF NOT EXISTS `note_version_removed` (
	`id` text PRIMARY KEY NOT NULL,
	`removed_at` integer NOT NULL
);
