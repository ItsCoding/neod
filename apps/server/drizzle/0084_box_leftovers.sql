-- What a job left on a box other than this server (a half-copied volume, a machine whose undo could not run) when its connection broke or
-- its process was killed. The server removes a thing from the box only while it is provably the job's own and nothing suggests that
-- somebody has used it since; anything else is kept and shown to the owner. The row goes when the thing is gone from the box.
-- `stamp`: what the box said about the thing when the job made or filled it (null when the job never saw it); `held`: why the server
-- keeps the thing (shown in the attention list for as long as the row is there).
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
	`last_error` text,
	`stamp` text,
	`held` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `box_leftover_thing` ON `box_leftover` (`box_id`,`kind`,`pool`,`name`);
