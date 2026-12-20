-- ===== 2c.5: persisted VM metrics history =====
-- One row per point a machine's tier took (tier: fine, medium or coarse; ts: UTC epoch ms of the point). point is the
-- VmStatsPoint as JSON. Rows older than their tier's span are deleted in the transaction that writes the next ones.
CREATE TABLE `vm_metric_sample` (
	`uuid` text NOT NULL,
	`tier` text NOT NULL,
	`ts` integer NOT NULL,
	`point` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `vm_metric_sample_uuid_tier_ts_idx` ON `vm_metric_sample` (`uuid`,`tier`,`ts`);
