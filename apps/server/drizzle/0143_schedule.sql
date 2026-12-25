-- What the server does at a given time (apps/server/src/schedule), first used by the reminders of Notes. A claimed row stays,
-- so that it is never done twice. An older neod ignores the table; after coming back the rows are worked out again.
CREATE TABLE IF NOT EXISTS `schedule_item` (
	`kind` text NOT NULL,
	-- what is to be done; the same key is the same thing
	`key` text NOT NULL,
	`at` integer NOT NULL,
	-- JSON, ids only
	`payload` text NOT NULL,
	`claimed_at` integer,
	`result` text,
	PRIMARY KEY (`kind`, `key`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `schedule_item_open_idx` ON `schedule_item` (`at`) WHERE `claimed_at` IS NULL;
