-- ===== Assistant: chats, messages, runs, usage, memory, attachments and screenshots (lane A0) =====
-- Every assistant table comes in this one migration (spec 4). Times are epoch milliseconds. Costs are micro-dollars, rounded
-- up per model call (spec 2.5). The services that write these rows are in apps/server/src/assistant/.

-- assistant_chat: one row per chat. `state` is the state of its active run, or `idle`. `leaf_id` is the message the chat
-- continues from (messages form a tree, see assistant_message). `granted_machines` is a JSON list of the machine names the
-- owner gave "Allow for this chat" (spec 3). Chats are kept until the owner deletes them.
CREATE TABLE IF NOT EXISTS `assistant_chat` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`model` text NOT NULL,
	`level` text NOT NULL,
	`state` text DEFAULT 'idle' NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`needs_you` integer DEFAULT 0 NOT NULL,
	`granted_machines` text DEFAULT '[]' NOT NULL,
	`leaf_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_chat_updated_idx` ON `assistant_chat` (`updated_at`);
--> statement-breakpoint

-- assistant_message: the UI message parts in `content` (JSON). `parent_id` is the message this one answers (null for the first).
CREATE TABLE IF NOT EXISTS `assistant_message` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL REFERENCES `assistant_chat`(`id`) ON DELETE CASCADE,
	`parent_id` text,
	`role` text NOT NULL,
	`content` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`run_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_message_chat_created_idx` ON `assistant_message` (`chat_id`,`created_at`);
--> statement-breakpoint

-- assistant_run: one row per run. At most one run is active in the whole server (the run slot); a run that was active when the
-- server stopped is marked `interrupted` at start, which frees the slot.
CREATE TABLE IF NOT EXISTS `assistant_run` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL REFERENCES `assistant_chat`(`id`) ON DELETE CASCADE,
	`state` text NOT NULL,
	`steps` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_run_chat_started_idx` ON `assistant_run` (`chat_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_run_state_idx` ON `assistant_run` (`state`);
--> statement-breakpoint

-- assistant_usage: one row per model call, with the tokens and the cost it was priced at (prices change; the row keeps its cost).
-- Month and chat totals are sums over this table. A row survives the deletion of its chat (the chat is cleared, the cost stays), so
-- deleting a chat never lowers the month's total or hides the monthly warning.
CREATE TABLE IF NOT EXISTS `assistant_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text REFERENCES `assistant_chat`(`id`) ON DELETE SET NULL,
	`run_id` text,
	`model` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cost_micros` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_usage_chat_idx` ON `assistant_usage` (`chat_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_usage_created_idx` ON `assistant_usage` (`created_at`);
--> statement-breakpoint

-- assistant_memory: what the Assistant (or the owner, `manual` = 1) keeps across chats (spec 9). The source chat is cleared when
-- that chat is deleted; the text stays.
CREATE TABLE IF NOT EXISTS `assistant_memory` (
	`id` text PRIMARY KEY NOT NULL,
	`text` text NOT NULL,
	`source_chat_id` text REFERENCES `assistant_chat`(`id`) ON DELETE SET NULL,
	`source_title` text,
	`manual` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_memory_created_idx` ON `assistant_memory` (`created_at`);
--> statement-breakpoint

-- assistant_attachment: a file or image the owner sent in a chat. `message_id` is null until the file is sent with a message.
-- Files live under /var/lib/neo/assistant/attachments (`path`).
CREATE TABLE IF NOT EXISTS `assistant_attachment` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL REFERENCES `assistant_chat`(`id`) ON DELETE CASCADE,
	`message_id` text REFERENCES `assistant_message`(`id`) ON DELETE SET NULL,
	`name` text NOT NULL,
	`mime` text NOT NULL,
	`bytes` integer NOT NULL,
	`path` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_attachment_chat_idx` ON `assistant_attachment` (`chat_id`);
--> statement-breakpoint

-- assistant_shot: a screenshot of a machine taken for a step of a run (spec 6). The file is under /var/lib/neo/assistant/shots
-- (`path`), mode 0600. `width` and `height` are the pixels of the image; the scale kept per machine maps coordinates back.
CREATE TABLE IF NOT EXISTS `assistant_shot` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL REFERENCES `assistant_chat`(`id`) ON DELETE CASCADE,
	`run_id` text,
	`machine` text NOT NULL,
	`step_no` integer NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`bytes` integer NOT NULL,
	`path` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_shot_run_idx` ON `assistant_shot` (`run_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `assistant_shot_chat_idx` ON `assistant_shot` (`chat_id`);
