-- The last lists of containers, images, volumes and networks of each box (second box, phase 3), kept so that a box that is away, or
-- was away when neod started, still shows what it had, marked offline. One row per box; each column is the JSON of one list as the
-- box gave it, NULL while the box has not given that one.
CREATE TABLE IF NOT EXISTS `box_docker` (
	`box_id` text PRIMARY KEY NOT NULL,
	`containers` text,
	`images` text,
	`volumes` text,
	`networks` text,
	`seen_at` integer NOT NULL
);
