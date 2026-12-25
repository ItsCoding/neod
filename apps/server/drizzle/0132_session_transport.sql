CREATE TABLE IF NOT EXISTS `session_transport` (
	`session_id` text PRIMARY KEY NOT NULL REFERENCES `session`(`id`) ON DELETE cascade
);
