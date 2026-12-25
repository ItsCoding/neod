-- Drive health and disk use: daily sums per app, program and drive, what neod knows of each drive, and the last raw counters of
-- each box. Every number column that only one of the two writers of a row knows has a default or may be NULL.
CREATE TABLE IF NOT EXISTS `disk_app_day` (
	`box` text NOT NULL,
	`day` text NOT NULL,
	`app_kind` text NOT NULL,
	`app` text NOT NULL,
	`part` text NOT NULL,
	`read_bytes` integer NOT NULL,
	`write_bytes` integer NOT NULL,
	PRIMARY KEY(`box`, `day`, `app_kind`, `app`, `part`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `disk_program_day` (
	`day` text NOT NULL,
	`app_kind` text NOT NULL,
	`app` text NOT NULL,
	`part` text NOT NULL,
	`program` text NOT NULL,
	`read_bytes` integer NOT NULL,
	`write_bytes` integer NOT NULL,
	PRIMARY KEY(`day`, `app_kind`, `app`, `part`, `program`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `disk_drive_day` (
	`box` text NOT NULL,
	`drive` text NOT NULL,
	`day` text NOT NULL,
	`read_bytes` integer DEFAULT 0 NOT NULL,
	`write_bytes` integer DEFAULT 0 NOT NULL,
	`covered_ms` integer DEFAULT 0 NOT NULL,
	`bad_sectors` integer,
	`crc_errors` integer,
	PRIMARY KEY(`box`, `drive`, `day`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `disk_drive` (
	`box` text NOT NULL,
	`drive` text NOT NULL,
	`drive_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`bus` text DEFAULT 'other' NOT NULL,
	`size` integer DEFAULT 0 NOT NULL,
	`summary` text,
	`reading` text,
	`read_at` integer,
	`own_bytes` integer DEFAULT 0 NOT NULL,
	`counted_since` integer,
	`unit_bytes` integer,
	`anchor_raw` integer,
	`anchor_own` integer,
	`rating_tb` real,
	`short_life` integer DEFAULT false NOT NULL,
	`seen_at` integer NOT NULL,
	PRIMARY KEY(`box`, `drive`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `disk_count_state` (
	`box` text PRIMARY KEY NOT NULL,
	`boot_id` text NOT NULL,
	`uptime_ms` integer NOT NULL,
	`wall_ms` integer NOT NULL,
	`state` text NOT NULL
);
