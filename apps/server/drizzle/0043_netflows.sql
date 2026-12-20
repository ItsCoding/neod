-- ===== Network flows (NF1): who talked to what =====
-- (This file only adds tables, so a release that is older than the database ignores them.) Times are epoch milliseconds.
-- flow_bucket: one row per 5 minutes x owner x direction x peer x port x protocol, kept 7 days. `peer_ip` is `*` in the row that
-- gathers the peers beyond the 500 an owner may have in one bucket. `lossy` is 1 when a window that fed it lost conntrack events.
-- Rows without bytes and without connections are not stored.
CREATE TABLE IF NOT EXISTS `flow_bucket` (
	`bucket` integer NOT NULL,
	`owner` text NOT NULL,
	`direction` text NOT NULL,
	`peer_ip` text NOT NULL,
	`port` integer NOT NULL,
	`proto` text NOT NULL,
	`owner_label` text NOT NULL,
	`owner_kind` text NOT NULL,
	`peer_name` text NOT NULL,
	`name_source` text NOT NULL,
	`scope` text NOT NULL,
	`bytes_in` integer NOT NULL DEFAULT 0,
	`bytes_out` integer NOT NULL DEFAULT 0,
	`connections` integer NOT NULL DEFAULT 0,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	`country` text,
	`as_org` text,
	`lat` real,
	`lon` real,
	`lossy` integer NOT NULL DEFAULT 0,
	PRIMARY KEY (`bucket`, `owner`, `direction`, `peer_ip`, `port`, `proto`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `flow_bucket_owner_idx` ON `flow_bucket` (`owner`, `bucket`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `flow_bucket_peer_idx` ON `flow_bucket` (`peer_ip`, `bucket`);
--> statement-breakpoint
-- flow_daily: the same one day at a time, kept 90 days. Outbound keeps the destination; inbound keeps only the service
-- (owner x port x protocol) and the scope of who came, so `peer_ip` is empty for it.
CREATE TABLE IF NOT EXISTS `flow_daily` (
	`day` integer NOT NULL,
	`owner` text NOT NULL,
	`direction` text NOT NULL,
	`peer_ip` text NOT NULL,
	`port` integer NOT NULL,
	`proto` text NOT NULL,
	`scope` text NOT NULL,
	`owner_label` text NOT NULL,
	`owner_kind` text NOT NULL,
	`peer_name` text NOT NULL,
	`name_source` text NOT NULL,
	`bytes_in` integer NOT NULL DEFAULT 0,
	`bytes_out` integer NOT NULL DEFAULT 0,
	`connections` integer NOT NULL DEFAULT 0,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	`country` text,
	`as_org` text,
	`lat` real,
	`lon` real,
	`lossy` integer NOT NULL DEFAULT 0,
	PRIMARY KEY (`day`, `owner`, `direction`, `peer_ip`, `port`, `proto`, `scope`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `flow_daily_owner_idx` ON `flow_daily` (`owner`, `day`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `flow_daily_peer_idx` ON `flow_daily` (`peer_ip`, `day`);
--> statement-breakpoint
-- flow_seen: every destination key an owner has been seen to talk to (a name the owner asked for, else the address), for the
-- "new destination" badge. `learned` is 1 when it was first seen while the learning period ran: those are never "new".
CREATE TABLE IF NOT EXISTS `flow_seen` (
	`owner` text NOT NULL,
	`key` text NOT NULL,
	`basis` text NOT NULL,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	`learned` integer NOT NULL DEFAULT 0,
	`dismissed` integer NOT NULL DEFAULT 0,
	PRIMARY KEY (`owner`, `key`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `flow_seen_last_idx` ON `flow_seen` (`last_seen`);
--> statement-breakpoint
-- the badge (every live tick), the list and the count of the day read the keys by first_seen
CREATE INDEX IF NOT EXISTS `flow_seen_first_idx` ON `flow_seen` (`first_seen`);
--> statement-breakpoint
-- flow_alert: the owners whose new destinations are reported ("Tell me").
CREATE TABLE IF NOT EXISTS `flow_alert` (
	`owner` text PRIMARY KEY NOT NULL,
	`updated_at` integer NOT NULL
);
