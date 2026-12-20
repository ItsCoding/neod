-- ===== 4.3a/4.3b: VM backups =====
-- backup_schedule: the schedule of one machine (json: BackupSchedule, RetentionPolicy). A machine without a row uses the
-- defaults of Settings > Backups. `updated_at` is when the owner last saved it: a schedule saved after its planned time
-- of the day does not run for that time.
CREATE TABLE `backup_schedule` (
	`machine_uuid` text PRIMARY KEY NOT NULL,
	`enabled` integer NOT NULL,
	`schedule` text NOT NULL,
	`retention` text NOT NULL,
	`target` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
-- vm_backup: one row per backup attempt. `path` is relative to the share: <folder>/<machine dir>/<yyyymmdd-hhmmss>.
CREATE TABLE `vm_backup` (
	`id` text PRIMARY KEY NOT NULL,
	`machine_uuid` text NOT NULL,
	`machine_name` text NOT NULL,
	`mount` text NOT NULL,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`bytes` integer,
	`job_id` text,
	`verified_at` integer,
	`message` text,
	`consistent` text,
	`firmware_encrypted` integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX `vm_backup_machine_idx` ON `vm_backup` (`machine_uuid`, `started_at`);
