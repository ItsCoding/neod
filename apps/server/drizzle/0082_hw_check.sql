-- Hardware check: the history of the checks of a box (memory, disk, processor, network), so a box can be compared with itself later
-- and with the other box. `result` holds the parsed results as JSON (never the raw report: no serial numbers, no paths).
-- `box` is `local` or a box id; `box_name` is the name it had when the check ran, so a row outlives a removed box.
CREATE TABLE IF NOT EXISTS `hw_check` (
	`id` text PRIMARY KEY NOT NULL,
	`box` text NOT NULL,
	`box_name` text NOT NULL,
	`state` text NOT NULL,
	`parts` text NOT NULL,
	`disk` text NOT NULL,
	`verdict` text,
	`result` text,
	`message` text,
	`actor` text,
	`started_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `hw_check_box_started` ON `hw_check` (`box`, `started_at`);
