-- ===== Settings > Updates: the history of apt runs =====
-- One row per run of the five neo-apt units that neo started (a check, an upgrade, the automatic security updates switched on or
-- off). `invocation` is the systemd invocation id of the run, so a run is never confused with an earlier one of the same unit.
-- `result` holds the parsed list of a check (json), `log` the end of the unit's log (at most 256 KiB, redacted by the helper).
-- A run that was `running` when neo stopped is settled at the next start. IF NOT EXISTS: the migration may run on a database
-- that a newer build already touched.
CREATE TABLE IF NOT EXISTS `apt_run` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`invocation` text,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`exit_status` integer,
	`actor` text,
	`summary` text DEFAULT '' NOT NULL,
	`result` text,
	`log` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `apt_run_started_idx` ON `apt_run` (`started_at`);
