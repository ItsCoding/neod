-- Activity of a second box: the same history as this server keeps about itself, in tables of its own with the box in every
-- row. Tables of their own, not a column in `activity_sample` and friends: the statements can run again, and an older neod
-- (after a rollback) neither reads them nor mixes a box's rows into this server's graphs. Removing a box removes its rows.
CREATE TABLE IF NOT EXISTS `activity_box_sample` (
	`box` text NOT NULL,
	`ts` integer NOT NULL,
	`tier` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`cpu_pct` real DEFAULT 0 NOT NULL,
	`mem_bytes` integer DEFAULT 0 NOT NULL,
	`io_read_bps` real DEFAULT 0 NOT NULL,
	`io_write_bps` real DEFAULT 0 NOT NULL,
	`net_rx_bps` real DEFAULT 0 NOT NULL,
	`net_tx_bps` real DEFAULT 0 NOT NULL,
	`used_bytes` integer,
	`total_bytes` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_box_sample_series_idx` ON `activity_box_sample` (`box`, `kind`, `key`, `tier`, `ts`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_box_sample_tier_ts_idx` ON `activity_box_sample` (`tier`, `ts`);
--> statement-breakpoint
-- one box's rows of one tier by age: what a save removes, and when the box was last saved. Both run on the panel's one
-- thread and must not go through the box's history. Not (`box`, `ts`): SQLite then removes old rows by going through every
-- row of the box that is older than the tier keeps, of all tiers.
CREATE INDEX IF NOT EXISTS `activity_box_sample_box_tier_ts_idx` ON `activity_box_sample` (`box`, `tier`, `ts`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `activity_box_metric` (
	`box` text NOT NULL,
	`series` text NOT NULL,
	`tier` text NOT NULL,
	`at` integer NOT NULL,
	`value` real NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `activity_box_metric_series_tier_at_unique` ON `activity_box_metric` (`box`, `series`, `tier`, `at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_box_metric_tier_at_idx` ON `activity_box_metric` (`tier`, `at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_box_metric_box_tier_at_idx` ON `activity_box_metric` (`box`, `tier`, `at`);
--> statement-breakpoint
-- A box has no NAS part: no shares of the panel are mounted there.
CREATE TABLE IF NOT EXISTS `process_box_recorded` (
	`box` text NOT NULL,
	`minute` integer NOT NULL,
	`seconds` integer NOT NULL,
	`process_seconds` integer DEFAULT 0 NOT NULL,
	`processes_partial` integer DEFAULT 0 NOT NULL,
	`disk_bytes` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`box`, `minute`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `process_box_minute` (
	`box` text NOT NULL,
	`minute` integer NOT NULL,
	`app_kind` text NOT NULL,
	`app` text NOT NULL,
	`service` text,
	`program` text NOT NULL,
	`processes` integer DEFAULT 1 NOT NULL,
	`command` text,
	`read_bytes` integer NOT NULL,
	`write_bytes` integer NOT NULL,
	`net_rx_bytes` integer DEFAULT 0 NOT NULL,
	`net_tx_bytes` integer DEFAULT 0 NOT NULL,
	`cpu_ms` integer DEFAULT 0 NOT NULL,
	`nas` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `process_box_minute_minute` ON `process_box_minute` (`box`, `minute`);
