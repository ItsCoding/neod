-- ===== Connectivity monitor: the editable list of targets =====
-- One row per target the owner (or the defaults) lists in Settings > Connectivity. The defaults are written by the service on
-- its first start, not here, so the list lives in one place (packages/shared/src/connectivity.ts). `is_default` marks the ones
-- neo ships (they keep their id when put back); `position` is the order of the list.
CREATE TABLE IF NOT EXISTS `connectivity_target` (
	`id` text PRIMARY KEY NOT NULL,
	`position` integer NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`target_group` text NOT NULL,
	`host` text,
	`port` integer,
	`url` text,
	`expect_status` integer,
	`query` text,
	`builtin` text,
	`interval_sec` integer DEFAULT 30 NOT NULL,
	`timeout_ms` integer DEFAULT 3000 NOT NULL,
	`threshold` integer DEFAULT 3 NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`is_default` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `connectivity_target_name_unique` ON `connectivity_target` (`name`);
