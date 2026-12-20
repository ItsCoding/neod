-- ===== Maintenance: changelog risk reports (M3) =====
-- changelog_report: one report per group of waiting updates (a target and the hash of its update set). `status` is ok /
-- incomplete / failed / no-versions; `risk` is none / low / medium / high, or `unknown` when there is no verdict. For a report
-- that is not ok, `summary` says why in plain words. `breaking`, `actions`, `sources` and `read` are JSON. `read` is what the
-- run looked at ({items, bytes, notes}). `title` is the name the list shows, kept so a report outlives its target. Reports older
-- than 180 days are deleted. Times are epoch milliseconds; `cost_micros` is in micro-dollars.
CREATE TABLE IF NOT EXISTS `changelog_report` (
	`id` text PRIMARY KEY NOT NULL,
	`target_kind` text NOT NULL,
	`target_ref` text NOT NULL,
	`title` text NOT NULL,
	`update_hash` text NOT NULL,
	`status` text NOT NULL,
	`risk` text NOT NULL,
	`summary` text NOT NULL DEFAULT '',
	`breaking` text NOT NULL DEFAULT '[]',
	`actions` text NOT NULL DEFAULT '[]',
	`sources` text NOT NULL DEFAULT '[]',
	`read` text NOT NULL DEFAULT '{"items":0,"bytes":0,"notes":[]}',
	`model` text,
	`input_tokens` integer NOT NULL DEFAULT 0,
	`output_tokens` integer NOT NULL DEFAULT 0,
	`web_searches` integer NOT NULL DEFAULT 0,
	`web_fetches` integer NOT NULL DEFAULT 0,
	`cost_micros` integer NOT NULL DEFAULT 0,
	`created_at` integer NOT NULL,
	`job_id` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `changelog_report_target_idx` ON `changelog_report` (`target_kind`, `target_ref`, `created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `changelog_report_created_idx` ON `changelog_report` (`created_at`);
--> statement-breakpoint
-- assistant_usage.source: `chat` for the Assistant's own calls, `maintenance` for changelog reports. The month total counts both.
-- (ALTER TABLE ADD COLUMN is not repeatable in SQLite: the migrator runs this file once, the journal keeps track.)
ALTER TABLE `assistant_usage` ADD COLUMN `source` text NOT NULL DEFAULT 'chat';
