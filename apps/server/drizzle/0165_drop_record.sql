-- Drop: what was sent to one device and whether it got there, how often a link's file was taken, and which items a
-- link of several files holds a copy of.
CREATE TABLE IF NOT EXISTS `drop_send` (
	`item_id` text NOT NULL,
	`device_id` text NOT NULL,
	`device_name` text NOT NULL,
	`from_id` text NOT NULL,
	`from_name` text NOT NULL,
	`sent_at` integer NOT NULL,
	`arrived_at` integer,
	PRIMARY KEY(`item_id`, `device_id`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_link_stat` (
	`link_id` text PRIMARY KEY NOT NULL,
	`downloads` integer DEFAULT 0 NOT NULL,
	`last_download_at` integer
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_copy_source` (
	`copy_id` text NOT NULL,
	`item_id` text NOT NULL,
	PRIMARY KEY(`copy_id`, `item_id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `drop_copy_source_item_idx` ON `drop_copy_source` (`item_id`);
