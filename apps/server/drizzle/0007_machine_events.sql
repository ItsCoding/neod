-- ===== 2a.14: machine event log and run times =====
-- machine_event: what the Logs tab shows, newest 2000 rows per machine (uuid). level: info | warn | error; source: neo | libvirt | agent.
-- machine_runtime: when the machine last started, so the Overview can show an uptime after neo restarted.
CREATE TABLE `machine_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`uuid` text NOT NULL,
	`ts` integer NOT NULL,
	`level` text NOT NULL,
	`source` text NOT NULL,
	`message` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `machine_event_uuid_ts_idx` ON `machine_event` (`uuid`,`ts`);
--> statement-breakpoint
CREATE TABLE `machine_runtime` (
	`uuid` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL
);
