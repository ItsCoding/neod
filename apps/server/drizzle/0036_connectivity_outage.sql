-- ===== Connectivity monitor: outage records =====
-- `scope` is `internet` or the id of a target. `ended_at` is null while the outage goes on. `targets` is a JSON list of
-- {id, name} that were down at some time during it. `note` says when the monitor itself was stopped during the outage.
-- Rows older than 90 days are removed by the service, under a hard row cap.
CREATE TABLE IF NOT EXISTS `connectivity_outage` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`targets` text DEFAULT '[]' NOT NULL,
	`note` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `connectivity_outage_scope_idx` ON `connectivity_outage` (`scope`, `started_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `connectivity_outage_started_idx` ON `connectivity_outage` (`started_at`);
