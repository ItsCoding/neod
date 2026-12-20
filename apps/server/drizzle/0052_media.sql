-- ===== TV versions for Jellyfin: scanned movies =====
-- media_item: one row per video file of a Jellyfin stack's media binds that the scan probed (TV versions themselves get no row).
-- `bind_host` is the host folder of the bind, `rel_path` the path of the file below it. `size` and `mtime_ms` say whether the file
-- changed since it was probed. `probe_json` is the typed probe, `verdict_json` the TV verdict (plays, audio fix, video fix, refused).
-- `status` is needs, queued, converting, done, failed, plays or refused. `status_detail` holds the reason of a failure; `part_job` is the id of the job that was writing a .part file for the row (the
-- file may still exist: only a .part of neo's own job is removed); `progress` is 0-1 while converting; `queued_at` orders the queue (oldest first).
CREATE TABLE IF NOT EXISTS `media_item` (
	`id` text PRIMARY KEY NOT NULL,
	`stack` text NOT NULL,
	`bind_host` text NOT NULL,
	`rel_path` text NOT NULL,
	`size` integer NOT NULL,
	`mtime_ms` integer NOT NULL,
	`probe_json` text NOT NULL,
	`verdict_json` text NOT NULL,
	`status` text NOT NULL,
	`status_detail` text,
	`progress` real,
	`queued_at` integer,
	`part_job` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `media_item_path_idx` ON `media_item` (`stack`, `bind_host`, `rel_path`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `media_item_status_idx` ON `media_item` (`stack`, `status`);
