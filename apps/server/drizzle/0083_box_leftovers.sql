-- What a job left on a box other than this server (a half-copied volume, a machine whose undo could not run) when its connection broke or
-- its process was killed. The server removes each row from the box as soon as the box is online; the row goes when the thing is gone.
CREATE TABLE IF NOT EXISTS `box_leftover` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`box_id` text NOT NULL,
	`kind` text NOT NULL,
	`pool` text DEFAULT '' NOT NULL,
	`name` text NOT NULL,
	`uuid` text,
	`job_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `box_leftover_thing` ON `box_leftover` (`box_id`,`kind`,`pool`,`name`);
