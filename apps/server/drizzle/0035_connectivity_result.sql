-- ===== Connectivity monitor: probe results, downsampled =====
-- One row per target and 5 minute bucket: how many probes answered and failed, the latency sum and maximum, and a histogram of the
-- latencies (a JSON array of counts per bin, packages/shared/src/connectivity.ts) so that percentiles merge over any range.
-- Rows older than 30 days are removed by the service, which also keeps the table under a hard row cap.
CREATE TABLE IF NOT EXISTS `connectivity_result` (
	`target_id` text NOT NULL,
	`bucket_ts` integer NOT NULL,
	`ok` integer DEFAULT 0 NOT NULL,
	`fail` integer DEFAULT 0 NOT NULL,
	`lat_sum` real DEFAULT 0 NOT NULL,
	`lat_max` real,
	`hist` text DEFAULT '[]' NOT NULL,
	PRIMARY KEY(`target_id`, `bucket_ts`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `connectivity_result_bucket_idx` ON `connectivity_result` (`bucket_ts`);
