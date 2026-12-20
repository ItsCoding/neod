-- ===== 4.4: Docker volume and stack-folder backups (restic) =====
-- backup_stack: what one stack backs up (a StackBackupConfig as JSON: the volumes, the project folder, stop-during-backup).
-- A stack without a row has the defaults. The Docker backup settings (target, schedule, retention) are in table `setting`,
-- key `backups.docker`; the repository password is the sealed secret `backups/docker/password`.
CREATE TABLE `backup_stack` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`config` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
-- docker_backup_run: one backup, restore or maintenance attempt. `stack_id` is null for maintenance. The job's own log
-- holds the detail; `error` is the one-line reason of a failure.
CREATE TABLE `docker_backup_run` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`stack_id` text,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`duration_ms` integer,
	`result` text NOT NULL,
	`snapshot_id` text,
	`bytes_added` integer,
	`error` text
);
--> statement-breakpoint
CREATE INDEX `docker_backup_run_at_idx` ON `docker_backup_run` (`at`);
