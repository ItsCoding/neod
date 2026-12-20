-- ===== Sign-in per network, known devices and the waiting approval =====
-- `session` gains the network it was made on (`lan|tailscale|internet`; null on a row from before this migration, which never
-- validates), the known device it belongs to (`login_device.id`; null on old rows, every new row sets it) and `critical_at`, the
-- time of the last password-and-code confirmation that a critical call (set up 2FA, save the access policy, create an API token)
-- consumes. Every session that is live at the migration ends: none of them has a network or a device.
-- `login_device`: one row per browser the owner approved. Only the hash of its cookie is stored. `approved_via` is `button` or
-- `cli`. `last_seen_at`/`last_network` are written at most once a minute. A revoked device keeps its row (`revoked_at`).
-- `login_approval`: the one device that waits for a press of the NUC's power button or `sudo neo device approve` (at most one row,
-- `id = 1`; a new one replaces it). The database is shared by the server, the CLI and `neo-power`. Only hashes of the challenge
-- and of the address are stored. `via` says what may approve it (`button` = button or CLI, `cli` = CLI only); `approved_at` is set
-- by the approval and the browser's next poll takes the row.
ALTER TABLE `session` ADD `network` text;
--> statement-breakpoint
ALTER TABLE `session` ADD `device_id` text;
--> statement-breakpoint
ALTER TABLE `session` ADD `critical_at` integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_device_idx` ON `session` (`device_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `login_device` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`approved_at` integer NOT NULL,
	`approved_via` text NOT NULL,
	`last_seen_at` integer,
	`last_network` text,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `login_device_token_hash_unique` ON `login_device` (`token_hash`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `login_approval` (
	`id` integer PRIMARY KEY NOT NULL,
	`challenge_hash` text NOT NULL,
	`ip_hash` text NOT NULL,
	`device_name` text NOT NULL,
	`network` text NOT NULL,
	`via` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`approved_at` integer,
	`approved_via` text,
	CONSTRAINT `login_approval_single` CHECK (`id` = 1)
);
--> statement-breakpoint
UPDATE `session` SET `revoked_at` = unixepoch() * 1000 WHERE `revoked_at` IS NULL;
