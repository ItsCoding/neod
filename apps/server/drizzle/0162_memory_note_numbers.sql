-- Memory: a short number by which a running note or summary of a project is named ("#12"). A number is given once and never
-- again: the counter of a project only goes up. Deleting a note or summary takes its number, however it is deleted.
CREATE TABLE IF NOT EXISTS `memory_note_counter` (
	`project_id` text PRIMARY KEY NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`last` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_note_number` (
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`item_id` text NOT NULL,
	`number` integer NOT NULL,
	PRIMARY KEY (`project_id`, `number`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_note_number_item_idx` ON `memory_note_number` (`item_id`, `project_id`);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `memory_running_note_number_gone` AFTER DELETE ON `memory_running_note`
BEGIN
	DELETE FROM `memory_note_number` WHERE `item_id` = OLD.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `memory_running_summary_number_gone` AFTER DELETE ON `memory_running_summary`
BEGIN
	DELETE FROM `memory_note_number` WHERE `item_id` = OLD.`id`;
END;
--> statement-breakpoint
-- Whether a note holds a sentence in the developer's own words, and no word of it: the words stay sealed. So the notes
-- that do are found however many came after them. SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file
-- once, in one transaction with its record.
ALTER TABLE `memory_running_note` ADD COLUMN `quoted` integer DEFAULT false NOT NULL;
