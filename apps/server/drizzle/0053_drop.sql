-- ===== neo Drop =====
-- drop_item: one entry of the Drop history. `kind` is file / folder / text / image. `rel_path` is the path under the Drop root
-- (items/<id>/...; null for text); `text` holds an inline text (at most 64 KiB). `origin_by` is owner or guest; the other origin
-- columns say which device (a session of the panel or `token:<id>`), room, link or label it came from. `kept` is 1 for an item
-- that never expires; `expires_at` is epoch milliseconds for a guest item that is not kept (null: no expiry). `deleted_at` marks
-- an item that was removed (the file is gone; the row stays for the audit trail of what was there). `hidden` is 1 for a frozen copy
-- that "Share link" in Files made: it is not in the history list and goes when no link needs it any more.
-- drop_device: one row per signed-in session that opened Drop, with an editable name ("Send to" lists them).
-- drop_upload: a resumable upload in progress. `owner` is owner / link:<id> / room:<id>; `received` counts the bytes that made it;
-- `rel_paths` is the JSON list of a folder upload's files; `staging_dir` is its local staging folder. `item_id` is the item folder
-- (items/<item_id>) a commit writes to, recorded before it starts writing: only such a recorded folder is ever deleted on a NAS.
-- drop_link, drop_room, drop_room_member: public links and rooms (D2, D3). Only the SHA-256 hex of a token is kept.
CREATE TABLE IF NOT EXISTS `drop_item` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`size` integer NOT NULL DEFAULT 0,
	`rel_path` text,
	`text` text,
	`origin_by` text NOT NULL,
	`origin_device_id` text,
	`origin_room_id` text,
	`origin_link_id` text,
	`origin_label` text,
	`created_at` integer NOT NULL,
	`kept` integer NOT NULL DEFAULT 0,
	`expires_at` integer,
	`deleted_at` integer,
	`file_count` integer,
	`hidden` integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `drop_item_created_idx` ON `drop_item` (`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `drop_item_expires_idx` ON `drop_item` (`expires_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_device` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`name` text NOT NULL,
	`user_agent` text NOT NULL DEFAULT '',
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `drop_device_session_unique` ON `drop_device` (`session_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_upload` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`declared_size` integer NOT NULL,
	`received` integer NOT NULL DEFAULT 0,
	`rel_paths` text,
	`staging_dir` text NOT NULL,
	`created_at` integer NOT NULL,
	`committed_at` integer,
	`item_id` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_link` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`kind` text NOT NULL,
	`item_id` text,
	`title` text NOT NULL DEFAULT '',
	`password_hash` text,
	`expires_at` integer NOT NULL,
	`cap_bytes` integer,
	`used_bytes` integer NOT NULL DEFAULT 0,
	`uses` integer NOT NULL DEFAULT 0,
	`last_used_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `drop_link_token_hash_unique` ON `drop_link` (`token_hash`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_room` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`title` text NOT NULL DEFAULT '',
	`password_hash` text,
	`expires_at` integer NOT NULL,
	`cap_bytes` integer NOT NULL,
	`used_bytes` integer NOT NULL DEFAULT 0,
	`direct_allowed` integer NOT NULL DEFAULT 0,
	`closed_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `drop_room_token_hash_unique` ON `drop_room` (`token_hash`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `drop_room_member` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`label` text NOT NULL,
	`joined_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `drop_room_member_room_idx` ON `drop_room_member` (`room_id`);
--> statement-breakpoint
-- api_token.kind: `mcp` (Claude Code, the default, so every token that exists stays one) or `drop-upload` (the iPhone Shortcut).
ALTER TABLE `api_token` ADD COLUMN `kind` text NOT NULL DEFAULT 'mcp';
