-- Where the data of an app lies (docs/storage-order.md). `stack_data_place` has a row only for an app whose new data goes to a data
-- disk. `stack_data` has one for each volume or folder neod has placed itself; one without a row is where the compose file puts it.
-- `disk_id` is the id of the data disk (`data_disk`.`disk_id`): the place alone does not tell, for a new disk may get the place of a broken one.
-- `stack_data_old` lists the copies no app uses any more, which stay until the owner deletes them.
CREATE TABLE IF NOT EXISTS `stack_data_place` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`place` text NOT NULL,
	`disk_id` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `stack_data` (
	`stack_id` text NOT NULL,
	`item` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`place` text NOT NULL,
	`disk_id` text,
	`volume` text,
	`path` text,
	`at` integer NOT NULL,
	PRIMARY KEY(`stack_id`, `item`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `stack_data_volume_idx` ON `stack_data` (`volume`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `stack_data_old` (
	`id` text PRIMARY KEY NOT NULL,
	`stack_id` text NOT NULL,
	`stack_name` text NOT NULL,
	`item` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`place` text NOT NULL,
	`disk_id` text,
	`volume` text,
	`path` text,
	`bytes` integer,
	`at` integer NOT NULL,
	`why` text NOT NULL
);
