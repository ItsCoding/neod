-- ===== Notes N1: the tree, tags and the Yjs documents of the Notes app =====
-- `note` is a folder or a page. Deleting a note (only ever done to a trashed one) takes its descendants, tags, updates and
-- snapshot with it (the foreign keys cascade). `plain_text` is the lowercased text of the page, refreshed whenever its
-- snapshot is written, and is what the search looks into. The attachment table (`note_file`) comes with N2 (0023).
CREATE TABLE `note` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_id` text,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`sort` integer NOT NULL,
	`plain_text` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`trashed_at` integer,
	FOREIGN KEY (`parent_id`) REFERENCES `note`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `note_parent_idx` ON `note` (`parent_id`);
--> statement-breakpoint
CREATE TABLE `note_tag` (
	`note_id` text NOT NULL,
	`tag` text NOT NULL,
	PRIMARY KEY(`note_id`, `tag`),
	FOREIGN KEY (`note_id`) REFERENCES `note`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `note_tag_tag_idx` ON `note_tag` (`tag`);
--> statement-breakpoint
-- The Yjs updates of a page since its snapshot, in the order they were accepted. `seq` only ever grows per page (it
-- continues after the snapshot's `up_to_seq`).
CREATE TABLE `note_update` (
	`note_id` text NOT NULL,
	`seq` integer NOT NULL,
	`bytes` blob NOT NULL,
	PRIMARY KEY(`note_id`, `seq`),
	FOREIGN KEY (`note_id`) REFERENCES `note`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- The whole Yjs state of a page as of update `up_to_seq`; the updates up to it are deleted when it is written.
CREATE TABLE `note_snapshot` (
	`note_id` text PRIMARY KEY NOT NULL,
	`bytes` blob NOT NULL,
	`up_to_seq` integer NOT NULL,
	FOREIGN KEY (`note_id`) REFERENCES `note`(`id`) ON UPDATE no action ON DELETE cascade
);
