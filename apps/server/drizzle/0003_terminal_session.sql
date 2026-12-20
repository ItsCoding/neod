CREATE TABLE `terminal_session` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`target` text NOT NULL,
	`user` text NOT NULL,
	`cwd` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_activity_at` integer NOT NULL,
	`pane_command` text,
	`scrollback_lines` integer NOT NULL,
	`state` text DEFAULT 'running' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `terminal_attachment` (
	`session_id` text NOT NULL,
	`device_id` text NOT NULL,
	`device_label` text NOT NULL,
	`device_kind` text NOT NULL,
	`role` text NOT NULL,
	`attached_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `device_id`),
	FOREIGN KEY (`session_id`) REFERENCES `terminal_session`(`id`) ON UPDATE no action ON DELETE cascade
);
