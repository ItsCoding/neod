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
	`sha256` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_agent_right` (
	`device_id` text PRIMARY KEY NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`allowed` integer NOT NULL
);
