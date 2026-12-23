-- Saved ssh servers (design 2026-12-23): the computers the owner saved in Terminal > Servers. No column holds a password or a
-- private key; both are sealed in the secret store as `ssh-servers/<id>/password` and `ssh-servers/<id>/key`.
-- `sign_in`: `key` or `password`. `password_epoch` grows with every save, clearing and "Try again" of the saved password; a
-- connection asks for the password of the epoch it was started with. `password_refused_*`: set while neod does not try it again.
CREATE TABLE IF NOT EXISTS `ssh_server` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`address` text NOT NULL,
	`port` integer DEFAULT 22 NOT NULL,
	`user` text NOT NULL,
	`jump_id` text,
	`host_key_type` text,
	`host_key_fingerprint` text,
	`host_key` text,
	`host_key_trusted_at` integer,
	`sign_in` text DEFAULT 'key' NOT NULL,
	`key_source` text DEFAULT 'own' NOT NULL,
	`vault_key_id` text,
	`key_installed_at` integer,
	`password_saved_at` integer,
	`password_epoch` integer DEFAULT 0 NOT NULL,
	`password_refused_at` integer,
	`password_refused_reason` text,
	`password_refused_question` text,
	`keep` text DEFAULT 'auto' NOT NULL,
	`tmux_present` integer,
	`tmux_checked_at` integer,
	`colour` text DEFAULT 'blue' NOT NULL,
	`group_name` text,
	`last_at` integer,
	`last_ok` integer,
	`last_text` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `ssh_server_name_idx` ON `ssh_server` (`name` COLLATE NOCASE);
