-- ===== 2a.10: chunked ISO uploads =====
-- One row per upload in progress. The bytes live in <uploads dir>/<id>.part until the upload job copies them into the pool.
-- state: open | finishing | done | aborted
CREATE TABLE `iso_upload` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`received_bytes` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`state` text DEFAULT 'open' NOT NULL
);
