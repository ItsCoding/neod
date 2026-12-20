-- ===== neo self-update by tarball (wave 2, lane UN) =====
-- `neo_update` is the history of updates and rollbacks of the neo release itself (Settings > Updates > neo). A row is made when the
-- owner confirms and ends as `succeeded` or `failed` once the installer unit has reported (status.json, read by the server that
-- starts after the update). `neo_update_upload` holds the one upload that may be in progress or waiting for the owner's go; it is a
-- table, not a file, so a restart of neo can resume an upload the same way an ISO upload resumes. Both are created only when missing:
-- running this file twice, or on a database that already has them, changes nothing.
CREATE TABLE IF NOT EXISTS `neo_update` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`from_version` text NOT NULL,
	`to_version` text NOT NULL,
	`state` text NOT NULL,
	`run_id` text,
	`db_copy` text,
	`from_migrations` integer NOT NULL,
	`to_migrations` integer NOT NULL,
	`message` text,
	`actor` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `neo_update_started_idx` ON `neo_update` (`started_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `neo_update_upload` (
	`id` text PRIMARY KEY NOT NULL,
	`file_name` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`received_bytes` integer NOT NULL,
	`state` text NOT NULL,
	`sha256` text,
	`summary` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
