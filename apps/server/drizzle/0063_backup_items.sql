-- ===== Backup items: docs/superpowers/specs/2026-12-15-backups-overview-disk-design.md (section 3, 6a, 8) =====
-- `backup_item`: one row per item of a kind that has no table of its own: neo itself (seeded below), folders of this host and, from
-- the other servers' milestone, server folders and compose projects. For a stack the row is only an overlay (`ref` is the stack id,
-- `enabled` and `schedule` are the stack's own switch and own schedule; the stack's choices stay in `backup_stack`). Machines keep
-- `backup_schedule` and `vm_backup`, stacks keep `backup_stack` and `docker_backup_run`: the items layer maps them, no history moves.
-- `schedule` is a JSON `ItemSchedule` or null (the group's defaults apply), `config` a JSON item configuration of the item's kind.
-- `backup_run`: the runs of those kinds (backup, restore, check, prune), with the columns of `BackupRunView`; `job_id` is the job
-- that ran it. `docker_backup_run.trigger` says who started a stack's run (null for rows from before: shown as manual).
CREATE TABLE IF NOT EXISTS `backup_item` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`ref` text,
	`name` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`schedule` text,
	`config` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `backup_item_kind_idx` ON `backup_item` (`kind`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `backup_run` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`kind` text NOT NULL,
	`trigger` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`result` text NOT NULL,
	`bytes` integer,
	`added_bytes` integer,
	`snapshot_id` text,
	`consistency` text,
	`verified_at` integer,
	`error` text,
	`pruned` integer DEFAULT 0 NOT NULL,
	`job_id` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `backup_run_item_started_idx` ON `backup_run` (`item_id`,`started_at`);
--> statement-breakpoint
INSERT OR IGNORE INTO `backup_item` (`id`, `kind`, `ref`, `name`, `enabled`, `schedule`, `config`, `created_at`, `updated_at`)
VALUES ('neo', 'neo', NULL, 'neo', 1, NULL, '{}', CAST(strftime('%s', 'now') AS integer) * 1000, CAST(strftime('%s', 'now') AS integer) * 1000);
--> statement-breakpoint
ALTER TABLE `docker_backup_run` ADD `trigger` text;
