-- ===== Notes N2: attachments =====
-- note_file: one row per stored attachment of a note. `name` is the cleaned display name, `stored_name` the file name the
-- server chose below `<notes root>/files/`. `note_id` is a plain label (no foreign key: the note tables belong to N1).
CREATE TABLE `note_file` (
	`id` text PRIMARY KEY NOT NULL,
	`note_id` text NOT NULL,
	`name` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`stored_name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `note_file_note_idx` ON `note_file` (`note_id`);
