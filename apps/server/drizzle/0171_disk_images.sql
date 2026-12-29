-- The library's disk images (docs/storage-order.md: the files are neod's, in `neo-iso` of the box). `disk_image`: what neod's own check
-- found; a row counts only while the file has the size and time it had then. `machine_origin`: the image a machine was made from (a copy, so
-- it holds nothing back). `machine_first_start`: how far the first start of a machine is that neod gave a name, a user or an identity.
-- It holds the user's name for the machine's page, and no key and no password. `ready_list`: the newest list of checksums that was used for a ready system.
CREATE TABLE IF NOT EXISTS `disk_image` (
	`box` text NOT NULL,
	`name` text NOT NULL,
	`format` text,
	`compressed` integer DEFAULT false NOT NULL,
	`virtual_bytes` integer,
	`file_bytes` integer NOT NULL,
	`sha256` text,
	`origin` text NOT NULL,
	`origin_ref` text,
	`maker_date` text,
	`checked_at` integer NOT NULL,
	`seen_bytes` integer NOT NULL,
	`seen_mtime` integer,
	PRIMARY KEY(`box`, `name`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `machine_origin` (
	`machine_uuid` text PRIMARY KEY NOT NULL,
	`image_box` text NOT NULL,
	`image_pool` text NOT NULL,
	`image_name` text NOT NULL,
	`made_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `machine_first_start` (
	`machine_uuid` text PRIMARY KEY NOT NULL,
	`box` text NOT NULL,
	`kind` text NOT NULL,
	`way` text NOT NULL,
	`state` text NOT NULL,
	`source` text,
	`user` text,
	`instance` text NOT NULL,
	`created_at` integer NOT NULL,
	`given_at` integer,
	`done_at` integer,
	`reason` text,
	`ran_ms` integer DEFAULT 0 NOT NULL,
	`runs` integer DEFAULT 0 NOT NULL,
	`restarted_at` integer,
	`cd_missing` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `ready_list` (
	`system` text NOT NULL,
	`arch` text NOT NULL,
	`list_at` integer NOT NULL,
	PRIMARY KEY(`system`, `arch`)
);
