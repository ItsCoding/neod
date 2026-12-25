CREATE TABLE IF NOT EXISTS `login_approval_mark` (
	`id` integer PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`contested` integer DEFAULT 0 NOT NULL
);
