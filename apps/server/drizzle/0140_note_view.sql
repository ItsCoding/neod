-- How one page is shown (full width or not). A table of its own: `note` stays as it is and an older neod ignores this one.
CREATE TABLE IF NOT EXISTS `note_view` (
	`note_id` text PRIMARY KEY NOT NULL,
	`full_width` integer NOT NULL,
	FOREIGN KEY (`note_id`) REFERENCES `note`(`id`) ON UPDATE no action ON DELETE cascade
);
