-- ===== Disk app: scan results =====
-- disk_scan: one row per scan of one root (a local file system or one NAS mount point). `kind` is local or nas, `state` is running,
-- done, incomplete (the time cap or Stop ended the walk: the tree is what was seen) or failed. `started_at` and `finished_at` are
-- epoch milliseconds. `tree` is the gzip of the pruned size tree as JSON (null while running and when a scan failed); owners are
-- never stored in it, they are computed when asked. The newest 30 rows with a tree per root are kept, and a few failed ones.
-- `skipped` is a JSON list of the mount points the walk did not enter (their size is not in the total); `origin` is nightly (the
-- 04:00 schedule) or manual (Scan now, a NAS share): Home's growth compares nightly scans.
CREATE TABLE IF NOT EXISTS `disk_scan` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`root` text NOT NULL,
	`kind` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`state` text NOT NULL,
	`total_disk` integer NOT NULL DEFAULT 0,
	`total_size` integer NOT NULL DEFAULT 0,
	`files` integer NOT NULL DEFAULT 0,
	`dirs` integer NOT NULL DEFAULT 0,
	`unreadable` integer NOT NULL DEFAULT 0,
	`tree` blob,
	`error` text,
	`skipped` text,
	`origin` text NOT NULL DEFAULT 'manual'
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `disk_scan_root_idx` ON `disk_scan` (`root`, `started_at`);
