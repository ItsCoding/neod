-- ===== Activity: saved history of what uses the host =====
-- activity_sample: one row per series (kind + key), tier and step. Tiers are `m1` (1 minute, kept 24 hours), `m5` (5 minutes, kept
-- 7 days) and `m30` (30 minutes, kept 30 days); each value is the mean of the live samples since the tier's last row. cpu_pct is a
-- percent of the whole host. used_bytes and total_bytes carry disks (kind `disk`) and memory limits. Rows leave with their tier
-- and under a hard cap, both enforced by the service that writes them.
CREATE TABLE IF NOT EXISTS `activity_sample` (
	`ts` integer NOT NULL,
	`tier` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`cpu_pct` real DEFAULT 0 NOT NULL,
	`mem_bytes` integer DEFAULT 0 NOT NULL,
	`io_read_bps` real DEFAULT 0 NOT NULL,
	`io_write_bps` real DEFAULT 0 NOT NULL,
	`net_rx_bps` real DEFAULT 0 NOT NULL,
	`net_tx_bps` real DEFAULT 0 NOT NULL,
	`used_bytes` integer,
	`total_bytes` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_sample_series_idx` ON `activity_sample` (`kind`,`key`,`tier`,`ts`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `activity_sample_tier_ts_idx` ON `activity_sample` (`tier`,`ts`);
