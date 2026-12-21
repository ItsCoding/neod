-- The last list of the machines of each box, kept so that a box that is away (or was away when neod started) still shows what it had,
-- marked offline. One row per box; `machines` is the JSON of the list as the box gave it.
CREATE TABLE IF NOT EXISTS `box_machine` (
	`box_id` text PRIMARY KEY NOT NULL,
	`machines` text NOT NULL,
	`seen_at` integer NOT NULL
);
