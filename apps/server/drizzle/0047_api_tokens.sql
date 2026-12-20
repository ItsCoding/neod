-- ===== API tokens (MCP access) =====
-- api_token: one row per token the owner made for Claude Code (or another MCP client). Only the sha-256 hex of the full token is kept
-- (`hash`); the plain token is shown once at creation and is never stored. `prefix` is the first 8 characters after `neo_`, for
-- display. `ceiling` is read / safe / control / always; `allow_shell` is the separate switch for the shell. `expires_at`, `last_used_at`
-- and `revoked_at` are epoch milliseconds (null: never expires, never used, not revoked). `last_source` is the IP of the last call.
-- A name is unique among tokens that are not revoked.
-- api_token_call: the call log of a token, newest 1000 rows per token. `summary` is the tool name and the target it names (never the
-- raw input), `outcome` is ran / refused / failed, `reason` says why a call was refused or failed.
CREATE TABLE IF NOT EXISTS `api_token` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`hash` text NOT NULL,
	`prefix` text NOT NULL,
	`ceiling` text NOT NULL,
	`allow_shell` integer NOT NULL DEFAULT 0,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`last_source` text,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `api_token_hash_unique` ON `api_token` (`hash`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `api_token_name_active_unique` ON `api_token` (`name`) WHERE `revoked_at` IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `api_token_call` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`token_id` text NOT NULL REFERENCES `api_token`(`id`) ON DELETE cascade,
	`at` integer NOT NULL,
	`tool` text NOT NULL,
	`summary` text NOT NULL,
	`outcome` text NOT NULL,
	`reason` text,
	`source` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `api_token_call_token_idx` ON `api_token_call` (`token_id`, `at`);
