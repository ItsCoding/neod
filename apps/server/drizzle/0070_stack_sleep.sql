-- ===== Sleep when idle: docs/superpowers/specs/2026-11-22-scale-to-zero-design.md (section 4; stacks only, milestone D1) =====
-- `sleep_target`: the switch and the settings of one target, and where it is now (`awake`, `sleeping`, `asleep`, `waking`,
-- `stopped`), so that a restart of neo keeps a sleeping stack reachable through the waker. `sleep_event`: the wake history,
-- kept 30 days. `kind` is `stack` (VMs are milestone D2).
CREATE TABLE IF NOT EXISTS `sleep_target` (
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`enabled` integer NOT NULL,
	`idle_minutes` integer NOT NULL,
	`mode` text NOT NULL,
	`ready_path` text NOT NULL,
	`ready_timeout` integer NOT NULL,
	`ignore_paths` text NOT NULL,
	`policies` text NOT NULL,
	`state` text NOT NULL,
	`state_since` integer NOT NULL,
	`last_activity_at` integer NOT NULL,
	`keep_until` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	PRIMARY KEY(`kind`, `ref`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `sleep_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`at` integer NOT NULL,
	`event` text NOT NULL,
	`tier` text NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `sleep_event_target_idx` ON `sleep_event` (`kind`, `ref`, `at`);
