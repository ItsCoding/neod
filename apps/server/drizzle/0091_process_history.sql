-- Activity > Processes > History: the biggest users of each minute, kept 7 days (at most 200,000 rows of process_minute).
-- `minute` is the start of the minute by the wall clock, in ms since the epoch. A minute that has a row in process_recorded
-- was recorded; "nothing happened" and "not recorded" differ by that row. File names and command lines are in here.
-- "Could not look" and "nobody" differ too: `process_seconds` and `share_seconds` say how much of the minute's processes and
-- share counters were read, `processes_partial` and `share_minute.partial` that not everything could be seen.
CREATE TABLE IF NOT EXISTS `process_recorded` (
	`minute` integer PRIMARY KEY NOT NULL,
	`seconds` integer NOT NULL,
	`share_seconds` integer DEFAULT 0 NOT NULL,
	`process_seconds` integer DEFAULT 0 NOT NULL,
	`processes_partial` integer DEFAULT 0 NOT NULL,
	`disk_bytes` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `share_minute` (
	`minute` integer NOT NULL,
	`share` text NOT NULL,
	`read_bytes` integer NOT NULL,
	`write_bytes` integer NOT NULL,
	`data_ops` integer NOT NULL,
	`list_ops` integer NOT NULL,
	`check_ops` integer NOT NULL,
	`neod_checks` integer DEFAULT 0 NOT NULL,
	`named` text NOT NULL,
	`partial` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`minute`, `share`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `process_minute` (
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
CREATE INDEX IF NOT EXISTS `process_minute_minute` ON `process_minute` (`minute`);
