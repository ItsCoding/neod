-- ===== Activity: the events timeline =====
-- activity_event: deploys, container restarts, VM state changes, backups, upgrades and (from the connectivity monitor) outages.
-- dedupe_key is unique when set, so a source that polls can write the same event every round and it stays one row. Rows older
-- than 30 days, and rows beyond a hard cap, are removed by the service.
CREATE TABLE IF NOT EXISTS `activity_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ts` integer NOT NULL,
	`kind` text NOT NULL,
	`severity` text DEFAULT 'info' NOT NULL,
	`title` text NOT NULL,
	`detail` text,
	`subject_kind` text,
	`subject_key` text,
	`source` text NOT NULL,
	`dedupe_key` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `activity_event_dedupe_unique` ON `activity_event` (`dedupe_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_event_ts_idx` ON `activity_event` (`ts`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_event_subject_idx` ON `activity_event` (`subject_kind`,`subject_key`,`ts`);
