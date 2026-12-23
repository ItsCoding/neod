-- The last list of the machines of each box, kept so that a box that is away (or was away when neod started) still shows what it had,
-- marked offline. One row per box; `machines` is the JSON of the list as the box gave it.
CREATE TABLE IF NOT EXISTS `box_machine` (
	`box_id` text PRIMARY KEY NOT NULL,
	`machines` text NOT NULL,
	`seen_at` integer NOT NULL
);
--> statement-breakpoint
-- The box whose image library an upload goes into, for an upload to a box other than this server (no row: this server). Kept in the
-- database so that an upload that outlives a restart does not end up in the wrong library.
CREATE TABLE IF NOT EXISTS `iso_upload_box` (
	`upload_id` text PRIMARY KEY NOT NULL REFERENCES `iso_upload`(`id`) ON DELETE CASCADE,
	`box` text NOT NULL
);
