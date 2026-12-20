-- ===== V1: ssh key vault =====
ALTER TABLE `ssh_key` ADD `last_used_at` integer;
--> statement-breakpoint
CREATE TABLE `known_host` (
	`host` text NOT NULL,
	`port` integer NOT NULL,
	`key_type` text NOT NULL,
	`fingerprint` text NOT NULL,
	`public_key` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	PRIMARY KEY(`host`, `port`, `key_type`)
);
-- ===== end of V1. V2 (TOTP) appends below: the first line of its section is the drizzle breakpoint marker, never a comment-only chunk =====

--> statement-breakpoint
-- ===== V2: totp =====
-- owner.totp_secret_enc (since 0000) holds the active secret, sealed with the data key (AAD owner-totp).
-- owner.totp_pending_enc holds the secret of a setup that totp.confirm has not accepted yet (AAD owner-totp-pending).
-- TOTP is on exactly when totp_secret_enc and totp_enabled_at are both set.
-- owner.totp_last_step is the newest 30 s time step a code was accepted for; a code is only accepted for a newer step.
ALTER TABLE `owner` ADD `totp_enabled_at` integer;
--> statement-breakpoint
ALTER TABLE `owner` ADD `totp_pending_enc` text;
--> statement-breakpoint
ALTER TABLE `owner` ADD `totp_last_step` integer;
--> statement-breakpoint
CREATE TABLE `totp_recovery_code` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`owner_id`) REFERENCES `owner`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `totp_recovery_code_code_hash_unique` ON `totp_recovery_code` (`code_hash`);
