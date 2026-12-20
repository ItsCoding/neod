-- ===== App Store: docs/superpowers/specs/2026-12-16-app-store-design.md (version 1) =====
-- `catalog_source`: one row per catalog (the last good commit and time, the error of the last attempt, what did not convert).
-- `catalog_app`: the manifest neo made of each template, with the time this box first saw it (0: at the first refresh); an app
-- that left the catalog is marked, not deleted. `stack_origin`: what a stack was installed from, with the compose text as
-- installed. Nothing here is a credential: generated values are variables of the stack.
CREATE TABLE IF NOT EXISTS `catalog_source` (
	`source` text PRIMARY KEY NOT NULL,
	`commit` text,
	`fetched_at` integer,
	`error` text,
	`failed` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `catalog_app` (
	`key` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`manifest` text NOT NULL,
	`first_seen` integer NOT NULL,
	`removed` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `stack_origin` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`source_hash` text NOT NULL,
	`converter_version` integer NOT NULL,
	`upstream_commit` text NOT NULL,
	`compose` text NOT NULL,
	`installed_at` integer NOT NULL
);
