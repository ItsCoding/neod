-- ===== 3.9 / 3.18: registries, image update checks, NAS mounts of stacks =====
-- registry: a login for a private registry. The password is not here: it is sealed as `registry/<id>/password`.
-- `last_check` is `{ at, ok, error }` as JSON; `allow_lan` lets the registry live on the private network.
CREATE TABLE `registry` (
	`id` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`username` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`allow_lan` integer DEFAULT 0 NOT NULL,
	`last_check` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `registry_host_unique` ON `registry` (`host`);
--> statement-breakpoint
-- image_update: what the last check found for an image reference used by a stack.
CREATE TABLE `image_update` (
	`ref` text PRIMARY KEY NOT NULL,
	`checked_at` integer NOT NULL,
	`local_digest` text,
	`remote_digest` text,
	`available` integer DEFAULT 0 NOT NULL,
	`error` text
);
--> statement-breakpoint
-- stack_mount: a mount the owner added to a stack in the panel (NAS folders, volumes). The generated override reads it.
CREATE TABLE `stack_mount` (
	`stack_id` text NOT NULL,
	`service` text NOT NULL,
	`target` text NOT NULL,
	`kind` text NOT NULL,
	`source` text NOT NULL,
	`read_only` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`stack_id`, `service`, `target`)
);
