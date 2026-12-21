-- Boxes: other servers that box 1 (this panel) runs. A box row exists only once the box has said hello; an adoption is the
-- one-time offer of a command that turns a fresh Debian 13 host into a box. The secret of an adoption is never stored, only its
-- hash; the private keys of a box are in the secret store (`box/<id>/ssh`, `box/<id>/terminal`).
CREATE TABLE IF NOT EXISTS `box` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL COLLATE NOCASE,
	`color` text NOT NULL,
	`address` text NOT NULL,
	`port` integer NOT NULL,
	`host_key` text NOT NULL,
	`machine_id` text NOT NULL,
	`mac` text,
	`release` text,
	`terminal_enabled` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `box_name_unique` ON `box` (`name`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `box_machine_id_unique` ON `box` (`machine_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `box_adoption` (
	`id` text PRIMARY KEY NOT NULL,
	`secret_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`control_public` text NOT NULL,
	`terminal_public` text NOT NULL,
	`release_file` text NOT NULL,
	`release_sha256` text NOT NULL,
	`script` text NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`failure` text,
	`created_at` integer NOT NULL
);
