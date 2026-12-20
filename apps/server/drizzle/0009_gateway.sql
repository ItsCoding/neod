-- ===== 1b.2b: the gateway's routes =====
-- gateway_route: one row per app that gets a name under the gateway's zone (label.<sub>.<base>). owner_kind/owner_ref say
-- who owns the route (the panel, a machine by uuid, a stack by id); one route per owner. upstream and access are JSON
-- (RouteUpstream, RouteAccess of @neo/shared). The gateway's own settings live in the setting table (key `gateway`).
CREATE TABLE `gateway_route` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_ref` text NOT NULL,
	`listener` text DEFAULT 'internal' NOT NULL,
	`upstream` text NOT NULL,
	`access` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_route_label_unique` ON `gateway_route` (`label`);
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_route_owner_unique` ON `gateway_route` (`owner_kind`,`owner_ref`);
