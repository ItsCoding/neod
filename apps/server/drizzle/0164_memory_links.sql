-- Memory connections: facts of a project that say the same, topics across projects, facts that fade, and projects kept
-- to themselves. A topic's name is sealed; `hash` is an HMAC by which the same name is found again. An older neod reads
-- none of this and writes its rows as before. SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once,
-- in one transaction with its record.
CREATE TABLE IF NOT EXISTS `memory_topic` (
	`id` text PRIMARY KEY NOT NULL,
	`sealed` blob NOT NULL,
	`hash` text NOT NULL,
	`from_project` text,
	`own_project` text REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`owner_named` integer DEFAULT false NOT NULL,
	`merged_into` text,
	`hidden_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_topic_hash_idx` ON `memory_topic` (`hash`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_fact_topic` (
	`fact_id` text NOT NULL REFERENCES `memory_fact`(`id`) ON DELETE cascade,
	`topic_id` text NOT NULL REFERENCES `memory_topic`(`id`) ON DELETE cascade,
	`by` text NOT NULL,
	`off` integer DEFAULT false NOT NULL,
	`sort_run` text,
	PRIMARY KEY (`fact_id`, `topic_id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_topic_topic_idx` ON `memory_fact_topic` (`topic_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_fact_apart` (
	`a` text NOT NULL REFERENCES `memory_fact`(`id`) ON DELETE cascade,
	`b` text NOT NULL REFERENCES `memory_fact`(`id`) ON DELETE cascade,
	PRIMARY KEY (`a`, `b`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_apart_b_idx` ON `memory_fact_apart` (`b`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_sort_run` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`model` text NOT NULL,
	`cap_micros` integer NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`total` integer NOT NULL,
	`sorted` integer DEFAULT 0 NOT NULL,
	`stayed` integer DEFAULT 0 NOT NULL,
	`unanswered` integer DEFAULT 0 NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
	`batch` text,
	`reason` text,
	`created_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_sort_change` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL REFERENCES `memory_sort_run`(`id`) ON DELETE cascade,
	`fact_id` text NOT NULL,
	`field` text NOT NULL,
	`was` text,
	`now` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_sort_change_run_idx` ON `memory_sort_change` (`run_id`);
--> statement-breakpoint
ALTER TABLE `memory_fact` ADD COLUMN `same_as` text;
--> statement-breakpoint
ALTER TABLE `memory_fact` ADD COLUMN `lasting` integer;
--> statement-breakpoint
ALTER TABLE `memory_fact` ADD COLUMN `kept_at` integer;
--> statement-breakpoint
ALTER TABLE `memory_fact` ADD COLUMN `sort_run` text;
--> statement-breakpoint
ALTER TABLE `memory_fact` ADD COLUMN `held` integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_fact_same_idx` ON `memory_fact` (`same_as`);
--> statement-breakpoint
ALTER TABLE `memory_project` ADD COLUMN `apart` integer DEFAULT false NOT NULL;
