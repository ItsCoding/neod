-- ===== Desktop view M9: the owner's own apps (spec 9.5, 9.11) =====
-- One row per custom app: a title, an http(s) address and an icon. `route_id` is set when the address is a device on the
-- home network that neo routes (the row of gateway_route, owner kind `app`, owner_ref = this id); the route itself keeps
-- the pinned address, who may open it and its access. Placement, folders and renames live in the `desktop` setting row.
CREATE TABLE `desktop_app` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`url` text NOT NULL,
	`icon` text NOT NULL,
	`route_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
