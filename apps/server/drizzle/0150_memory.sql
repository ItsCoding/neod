-- Memory: sessions of Claude Code stored on neod. These tables hold who sent what and what the owner said; the conversations
-- themselves are sealed files under /var/lib/neo/memory/, and the key of a project is in the secret store as
-- `memory/project/<id>`. Deleting a project row takes its answers, grants and sessions with it.
-- `memory_project.repository_key`: `repositoryKey` of the remote (@neo/shared), so two computers' clones become one project.
-- Not unique: a project with stored sessions is never merged into another, so two can hold one repository.
CREATE TABLE IF NOT EXISTS `memory_project` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`repository_key` text,
	`blocked` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_project_repository_key_idx` ON `memory_project` (`repository_key`);
--> statement-breakpoint
-- A computer with access; `token_id` is its `api_token` of kind `memory-device`. Removing access sets `revoked_at`.
-- `waiting`: how many rows it last said still wait there.
CREATE TABLE IF NOT EXISTS `memory_device` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`platform` text NOT NULL,
	`token_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	`waiting` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_device_token_unique` ON `memory_device` (`token_id`);
--> statement-breakpoint
-- One folder of one computer: `local_id` is the random id that computer made. `answer` NULL: asked, not answered.
-- `decided_in`: `device` or `app`. `keep_pending`: a Yes was taken back and the owner has not said keep or delete.
-- `folder`: the folder as the app shows it (the home folder as `~`), sent with a Yes.
-- `yes_at`: when the Yes in force began (again after a block too). A computer sends nothing written before it.
-- `held`: "facts" where a computer connected again said "Only facts" before it was asked here: it holds back, and lets
-- nothing leave the computer.
-- `taken_at`: when neod last took an answer in, by its own clock: what says which of two answers came first.
-- `app_at`: when the owner last answered in neod. A No the computer only remembers from before that does not beat it.
-- `held_by`: how much the computer's other connections held this Yes or "Only facts" back when that was last looked at
-- (2 to facts, 3 all). When it holds back less, the Yes starts anew: what was written meanwhile stays on the computer.
-- `was_no`: a No held here once, its own or one over another connection: the question about older sessions says so.
CREATE TABLE IF NOT EXISTS `memory_answer` (
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`local_id` text NOT NULL,
	`answer` text,
	`older` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	`decided_at` integer,
	`decided_in` text,
	`keep_pending` integer DEFAULT false NOT NULL,
	`folder` text,
	`yes_at` integer,
	`held` text,
	`taken_at` integer,
	`app_at` integer,
	`held_by` integer,
	`was_no` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_answer_device_local_unique` ON `memory_answer` (`device_id`, `local_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_answer_project_idx` ON `memory_answer` (`project_id`);
--> statement-breakpoint
-- The random ids of their installations that connections have said, as hashes. Connections with one in common are one
-- computer, for holding back only.
CREATE TABLE IF NOT EXISTS `memory_installation` (
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`installation` text NOT NULL,
	PRIMARY KEY(`device_id`, `installation`)
);
--> statement-breakpoint
-- "This is the same computer as …", said by the owner, who can take it back.
CREATE TABLE IF NOT EXISTS `memory_same` (
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`as_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	PRIMARY KEY(`device_id`, `as_id`)
);
--> statement-breakpoint
-- The owner let the answer of `by_device` count for what another connection's holds back: up to `level` (1: all, 2: facts),
-- while that answer stays at `revision`. No answer is rewritten, so taking the link back brings back exactly what was.
CREATE TABLE IF NOT EXISTS `memory_lift` (
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`local_id` text NOT NULL,
	`by_device` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`level` integer NOT NULL,
	`revision` integer NOT NULL,
	PRIMARY KEY(`device_id`, `local_id`, `by_device`),
	FOREIGN KEY(`device_id`, `local_id`) REFERENCES `memory_answer`(`device_id`, `local_id`) ON DELETE cascade
);
--> statement-breakpoint
-- Further projects a computer may search and read, besides those it sends.
CREATE TABLE IF NOT EXISTS `memory_grant` (
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	PRIMARY KEY(`device_id`, `project_id`)
);
--> statement-breakpoint
-- One session of Claude Code (`external_id` is its own id) as one computer sent it: a session taken up on a second computer
-- has a row per computer. `rows`: rows stored, which is also the highest number given.
-- `bytes`: the length of the session's file that counts. `indexed_rows`: how far the search index has read.
CREATE TABLE IF NOT EXISTS `memory_session` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`device_id` text NOT NULL REFERENCES `memory_device`(`id`),
	`external_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`started_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`rows` integer DEFAULT 0 NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`indexed_rows` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_session_project_external_device_unique` ON `memory_session` (`project_id`, `external_id`, `device_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_session_device_idx` ON `memory_session` (`device_id`);
