-- Memory: the shared folder "Agent files". The files lie in the login user's home folder; these rows say who wrote one last
-- (`by`: assistant, computer or owner) and with what content, and which computers may use the folder.
CREATE TABLE IF NOT EXISTS `memory_agent_file` (
	`name` text PRIMARY KEY NOT NULL,
	`by` text NOT NULL,
	`device_id` text,
	`project_id` text,
	`session` text,
	`at` integer NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`looked_at` integer
);
--> statement-breakpoint
-- The contents a file had before it was written over, the last ten of a name: the file lies in the folder's `.versions` under
-- `id`. `by` null: it was put there outside Memory; `sha256` is then empty.
CREATE TABLE IF NOT EXISTS `memory_agent_version` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`by` text,
	`device_id` text,
	`project_id` text,
	`session` text,
	`at` integer NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`replaced_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_agent_version_name_idx` ON `memory_agent_version` (`name`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_agent_right` (
	`device_id` text PRIMARY KEY NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`allowed` integer NOT NULL
);
