-- ===== Other servers backed up over SSH: docs/superpowers/specs/2026-12-15-backups-overview-disk-design.md (section 6a, 8 items 5, 15, 16) =====
-- `backup_server`: one row per server. The items of a server (`server-folders`, `server-project`) are rows of `backup_item` whose `ref`
-- is the server's id. neo's key for all servers is a sealed secret (`backup-servers/ssh-key`), never a column. The host key the owner
-- trusted at the first test is stored as `type base64` (a known_hosts key) with its SHA256 fingerprint; it is the only key ssh accepts.
-- `rights` is a JSON object (rsync, docker, dockerSudo, root, sudo), `last_test` a JSON object (at, ok, error).
CREATE TABLE IF NOT EXISTS `backup_server` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`address` text NOT NULL,
	`port` integer DEFAULT 22 NOT NULL,
	`user` text NOT NULL,
	`host_key_type` text,
	`host_key_fingerprint` text,
	`host_key` text,
	`system` text,
	`rights` text,
	`last_test` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `backup_server_name_idx` ON `backup_server` (`name` COLLATE NOCASE);
