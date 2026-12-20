-- ===== 3.8: publishing (internal names and direct ports of stacks; public hostnames are filled by 3.11) =====
-- stack_exposure: what the owner chose for the internal name of a stack. While the name is on, the service and port
-- are also on the `stack` row (`internal`, which the Compose override reads); this row keeps the whole choice, also
-- while the name is switched off. `access` is a RouteAccess as JSON; `check` the last RouteCheck of the route.
CREATE TABLE `stack_exposure` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`service` text NOT NULL,
	`port` integer NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`access` text NOT NULL,
	`check` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
-- stack_pending_change: a change of the internal name, the direct port or the LAN access that only a new deploy puts in
-- place (the Compose override changes). Cleared when a deploy of the stack succeeds; the attention list shows it.
CREATE TABLE `stack_pending_change` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
-- public_hostname: names under the owner's zone that the Cloudflare Tunnel serves (3.11 fills it, 3.8 reads it).
-- `stack_id` is null for the panel and the hooks hostname.
CREATE TABLE `public_hostname` (
	`id` text PRIMARY KEY NOT NULL,
	`stack_id` text,
	`kind` text NOT NULL,
	`hostname` text NOT NULL,
	`zone` text NOT NULL,
	`service` text,
	`port` integer,
	`access` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`dns_record_id` text,
	`access_app_id` text,
	`dns_state` text DEFAULT 'pending' NOT NULL,
	`last_check` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `public_hostname_hostname_unique` ON `public_hostname` (`hostname`);
--> statement-breakpoint
-- ===== 3.18: stack_nas_wanted (the owner wants the stack running while it depends on storage that is not always there) =====
-- Set when a stack that uses a NAS share was seen running or was asked to start; cleared when the owner stops, downs or
-- deletes it. After a reboot that came up before the share, it is what lets neo start the stack once the share is back.
CREATE TABLE `stack_nas_wanted` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`since` integer NOT NULL
);
