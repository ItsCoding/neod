-- Memory: the list of projects a computer ticked with the `neod` command, until the owner confirms it in neod. One per
-- computer: a later list takes the place of the earlier one. `notes`: after the confirmation, the ids of the folders whose
-- claude-mem notes wait to be imported, until the computer has said that claude-mem is there. The names go at the decision.
CREATE TABLE IF NOT EXISTS `memory_list` (
	`device_id` text PRIMARY KEY NOT NULL REFERENCES `memory_device`(`id`) ON DELETE cascade,
	`id` text NOT NULL,
	`created_at` integer NOT NULL,
	`items` text NOT NULL,
	`state` text NOT NULL,
	`replaced` integer NOT NULL,
	`notes` text
);
