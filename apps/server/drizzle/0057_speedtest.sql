-- ===== Speed test (Activity › Speed): one row per run =====
-- `trigger` is `schedule` or `manual`, `status` is `ok`, `partial`, `failed` or `skipped`. `error` is neo's own plain line. `loss` is
-- 0..1 over both ping bursts (null with `loss_reason` when ping could not run). `scores` and `points` are JSON: the three AIM scores,
-- and the per-request bandwidth points, the latency probes and the burst counts (a few kB; set to null after 90 days). A row
-- without `finished_at` is a run that was still going when neo stopped. Rows older than a year are removed by the service, under a
-- hard row cap. The `/locations` cache and the schedule live in the `setting` table (`speedtest.locations`, `speedtest.settings`).
CREATE TABLE IF NOT EXISTS `speedtest_run` (
	`id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`down_bps` real,
	`up_bps` real,
	`latency_ms` real,
	`jitter_ms` real,
	`latency_down_ms` real,
	`jitter_down_ms` real,
	`latency_up_ms` real,
	`jitter_up_ms` real,
	`loss` real,
	`loss_reason` text,
	`ip_version` integer,
	`colo` text,
	`colo_city` text,
	`colo_lat` real,
	`colo_lon` real,
	`city` text,
	`country` text,
	`asn` text,
	`public_ip` text,
	`client_lat` real,
	`client_lon` real,
	`bytes_down` integer,
	`bytes_up` integer,
	`scores` text,
	`points` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `speedtest_run_started_idx` ON `speedtest_run` (`started_at`);
