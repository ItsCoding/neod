-- Data disks (Disk > Drives): the second disks neod set up, one row for each place under /srv/disks. The name is the owner's.
CREATE TABLE IF NOT EXISTS `data_disk` (
	`slot` text PRIMARY KEY NOT NULL,
	`disk_id` text NOT NULL,
	`name` text NOT NULL,
	`fs_type` text NOT NULL,
	`fs_uuid` text NOT NULL,
	`drive_id` text NOT NULL,
	`removable` integer NOT NULL,
	`origin` text NOT NULL,
	`ejected` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`last_mounted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `data_disk_fs_uuid_idx` ON `data_disk` (`fs_uuid`);
