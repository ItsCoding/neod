-- ===== Activity: saved history of the hardware metrics =====
-- activity_metric: one row per series (a dotted name such as `cpu.thread.3.usage` or `power.package.w`), tier and step. Tiers are
-- the same as activity_sample's: `m1` (1 minute, kept 24 hours), `m5` (5 minutes, kept 7 days) and `m30` (30 minutes, kept 30
-- days); `value` is the mean of the live readings since the tier's last row. Rows leave with their tier and under a hard cap, both
-- enforced by the service that writes them (apps/server/src/activity/metric-store.ts). The unique index is also the one that
-- answers a range read of a series.
CREATE TABLE IF NOT EXISTS `activity_metric` (
	`series` text NOT NULL,
	`tier` text NOT NULL,
	`at` integer NOT NULL,
	`value` real NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `activity_metric_series_tier_at_unique` ON `activity_metric` (`series`,`tier`,`at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_metric_tier_at_idx` ON `activity_metric` (`tier`,`at`);
