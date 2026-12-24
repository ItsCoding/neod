CREATE TABLE IF NOT EXISTS `backup_note` (
	`run_id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`note` text,
	`keep` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `backup_note_item_idx` ON `backup_note` (`item_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `setting` (`key`, `value`, `updated_at`) VALUES ('backup.keep-since', CAST(unixepoch() * 1000 AS text), unixepoch() * 1000);
