-- Memory: what computers report about their work, pull requests, and the owner's notes on the timeline. No column holds a commit
-- subject, a branch, a pull request title or a note as plain text: they are sealed with the key `memory/activity/<project>` of the
-- secret store (`memory/activity/everywhere` for a note of no project). Deleting a project row takes its rows with it.
-- `session`: Claude Code's session id. `key`: one request, so that a second delivery is known. `cost`: what this request added to
-- the estimated cost, null where no price is known. `received_at`: when neod got the row, to name a late delivery.
CREATE TABLE IF NOT EXISTS `memory_usage` (
	`device_id` text NOT NULL,
	`session` text NOT NULL,
	`key` text NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`at` integer NOT NULL,
	`model` text NOT NULL,
	`agent` integer NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cache_read` integer NOT NULL,
	`cache_write` integer NOT NULL,
	`cost` real,
	`received_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`device_id`, `session`, `key`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_usage_at_idx` ON `memory_usage` (`at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_usage_project_idx` ON `memory_usage` (`project_id`);
--> statement-breakpoint
-- One reading of a limit. It belongs to the account, not to a project. `account` '': not known.
CREATE TABLE IF NOT EXISTS `memory_limit` (
	`device_id` text NOT NULL,
	`window` text NOT NULL,
	`at` integer NOT NULL,
	`account` text DEFAULT '' NOT NULL,
	`percent` real NOT NULL,
	`resets_at` integer,
	PRIMARY KEY(`device_id`, `window`, `at`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_limit_at_idx` ON `memory_limit` (`at`);
--> statement-breakpoint
-- A commit is known by its author time (`at`), a hash of its author and its place among that author's commits of that second
-- (`nth`): a rebase or an amend keeps all three and gives it another id.
CREATE TABLE IF NOT EXISTS `memory_commit` (
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`sha` text NOT NULL,
	`author` text NOT NULL,
	`device_id` text NOT NULL,
	`session` text,
	`at` integer NOT NULL,
	`nth` integer NOT NULL,
	`added` integer NOT NULL,
	`removed` integer NOT NULL,
	`files` integer NOT NULL,
	`sealed` blob,
	`by_claude` integer NOT NULL,
	`received_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`project_id`, `at`, `author`, `nth`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_commit_at_idx` ON `memory_commit` (`at`);
--> statement-breakpoint
-- Reports a computer's queue was too full to keep.
CREATE TABLE IF NOT EXISTS `memory_activity_loss` (
	`device_id` text NOT NULL,
	`at` integer NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`device_id`, `at`)
);
--> statement-breakpoint
-- One pull request. `state` and the times are set only where GitHub was asked.
CREATE TABLE IF NOT EXISTS `memory_pr` (
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`number` integer NOT NULL,
	`url` text,
	`sealed_title` blob,
	`state` text,
	`opened_at` integer,
	`merged_at` integer,
	`closed_at` integer,
	`fetched_at` integer,
	PRIMARY KEY(`project_id`, `number`)
);
--> statement-breakpoint
-- What a computer did to a pull request.
CREATE TABLE IF NOT EXISTS `memory_pr_seen` (
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`number` integer NOT NULL,
	`action` text NOT NULL,
	`at` integer NOT NULL,
	`device_id` text NOT NULL,
	`session` text,
	`received_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`project_id`, `number`, `action`, `at`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_pr_seen_at_idx` ON `memory_pr_seen` (`at`);
--> statement-breakpoint
-- How asking GitHub about a project's repository went.
CREATE TABLE IF NOT EXISTS `memory_github_repo` (
	`project_id` text PRIMARY KEY NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`etag` text,
	`checked_at` integer,
	`problem` text,
	`via` text,
	`floor` integer,
	`tried_at` integer
);
--> statement-breakpoint
-- Token sums of folders answered No: per computer, hour and model, and nothing that says which folder.
CREATE TABLE IF NOT EXISTS `memory_count` (
	`device_id` text NOT NULL,
	`hour` integer NOT NULL,
	`model` text NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cache_read` integer NOT NULL,
	`cache_write` integer NOT NULL,
	PRIMARY KEY(`device_id`, `hour`, `model`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_count_hour_idx` ON `memory_count` (`hour`);
--> statement-breakpoint
-- The deliveries of counts already taken, kept 30 days.
CREATE TABLE IF NOT EXISTS `memory_count_batch` (
	`device_id` text NOT NULL,
	`batch` text NOT NULL,
	`day` integer NOT NULL,
	PRIMARY KEY(`device_id`, `batch`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_note` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`at` integer NOT NULL,
	`sealed` blob NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_note_at_idx` ON `memory_note` (`at`);
