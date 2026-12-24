-- Notes databases (neo-notes-upgrade). A database is a `note` row of kind page plus a row here, so an older neod shows an empty
-- page and does not know these tables. Deleting that page for good takes everything along (cascade).
CREATE TABLE IF NOT EXISTS `note_database` (
	`note_id` text PRIMARY KEY NOT NULL REFERENCES `note`(`id`) ON DELETE cascade,
	-- columns, views and roles as JSON
	`schema` text NOT NULL,
	-- grows with every change of the schema or of an entry
	`rev` integer NOT NULL DEFAULT 0,
	`schema_at` integer NOT NULL,
	`schema_device` text NOT NULL DEFAULT '',
	`updated_at` integer NOT NULL,
	-- JSON: for how long the housekeeping has seen values of columns that nobody knows
	`orphans` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `note_entry` (
	`database_id` text NOT NULL REFERENCES `note_database`(`note_id`) ON DELETE cascade,
	`id` text NOT NULL,
	-- the entry's own note page, if it has one
	`page_id` text REFERENCES `note`(`id`) ON DELETE set null,
	`title` text NOT NULL,
	-- JSON by column id
	`data` text NOT NULL,
	`sort` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	-- the bytes it counts towards the limit of its database
	`bytes` integer NOT NULL,
	PRIMARY KEY (`database_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `note_entry_order_idx` ON `note_entry` (`database_id`, `deleted_at`, `sort`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `note_entry_page_idx` ON `note_entry` (`page_id`);
--> statement-breakpoint
-- An entry's page deleted for good, also by an older neod that knows nothing of this: the database counts it as a change.
CREATE TRIGGER IF NOT EXISTS `note_entry_page_gone` AFTER UPDATE OF `page_id` ON `note_entry`
WHEN new.`page_id` IS NULL AND old.`page_id` IS NOT NULL
BEGIN
	UPDATE `note_database` SET `rev` = `rev` + 1 WHERE `note_id` = old.`database_id`;
END;
--> statement-breakpoint
-- The list of changes of an entry.
CREATE TABLE IF NOT EXISTS `note_entry_change` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`database_id` text NOT NULL REFERENCES `note_database`(`note_id`) ON DELETE cascade,
	`entry_id` text NOT NULL,
	`at` integer NOT NULL,
	`device` text NOT NULL DEFAULT '',
	-- JSON: field, before, after
	`what` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `note_entry_change_idx` ON `note_entry_change` (`database_id`, `entry_id`, `seq`);
--> statement-breakpoint
-- Kept versions of the columns and views, like note_version for pages.
CREATE TABLE IF NOT EXISTS `note_database_version` (
	`id` text PRIMARY KEY NOT NULL,
	`database_id` text NOT NULL REFERENCES `note_database`(`note_id`) ON DELETE cascade,
	`at` integer NOT NULL,
	`kept_at` integer NOT NULL,
	`device` text NOT NULL DEFAULT '',
	`reason` text NOT NULL,
	`name` text,
	-- when its name was taken away
	`unnamed_at` integer,
	`content` blob NOT NULL,
	`sha256` text NOT NULL,
	`size` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `note_database_version_idx` ON `note_database_version` (`database_id`, `at`);
--> statement-breakpoint
-- Requests already done, so that one sent again does nothing and gets the same answer.
CREATE TABLE IF NOT EXISTS `note_database_request` (
	`database_id` text NOT NULL REFERENCES `note_database`(`note_id`) ON DELETE cascade,
	`command_id` text NOT NULL,
	`at` integer NOT NULL,
	-- the answer; empty once it was dropped
	`result` blob NOT NULL,
	-- 0 for an answer without values of entries, which stays when an entry is deleted for good
	`holds_values` integer NOT NULL DEFAULT 1,
	PRIMARY KEY (`database_id`, `command_id`)
);
