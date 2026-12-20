-- ===== Network app: LAN devices and their presence =====
-- `lan_device`: one row per MAC address (lower case). `name` is the owner's, `auto_name` comes from the network (reverse DNS,
-- mDNS, NetBIOS; `auto_source` says which). `kind` is the owner's icon choice. `pinned`, `manual` (added by hand) and `known`
-- (seen while learning, or dismissed) are 0/1. `ipv6` is a JSON array of at most 4 addresses. `graph_x`/`graph_y` are the
-- device's place in the Overview graph. `names_checked_at` is the last time an auto name was looked up.
-- `lan_presence`: one row per stretch of time a device was online; `to` is null while it still is (a stretch open when neo
-- stops is closed at the last heartbeat on the next start). The settings `lan.settings`, `lan.learningUntil`, `lan.heartbeat`
-- and `lan.graph` live in the `setting` table. Caps and retention are enforced by the service (see apps/server/src/lan/store.ts).
CREATE TABLE IF NOT EXISTS `lan_device` (
	`mac` text PRIMARY KEY NOT NULL,
	`name` text,
	`auto_name` text,
	`auto_source` text,
	`maker` text,
	`kind` text,
	`note` text,
	`pinned` integer DEFAULT false NOT NULL,
	`manual` integer DEFAULT false NOT NULL,
	`known` integer DEFAULT false NOT NULL,
	`private_mac` integer DEFAULT false NOT NULL,
	`first_seen` integer NOT NULL,
	`last_seen` integer,
	`last_ipv4` text,
	`ipv6` text,
	`graph_x` real,
	`graph_y` real,
	`names_checked_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `lan_device_last_seen_idx` ON `lan_device` (`last_seen`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `lan_presence` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mac` text NOT NULL,
	`from` integer NOT NULL,
	`to` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `lan_presence_mac_from_idx` ON `lan_presence` (`mac`,`from`);
