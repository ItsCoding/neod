-- neod (the database): sign-in attempts counted for the account, so that the command line can clear them. `key`: a known
-- device or a network. `last_at`: when the last counted attempt was, in epoch milliseconds.
CREATE TABLE IF NOT EXISTS `signin_failure` (
	`key` text PRIMARY KEY NOT NULL,
	`failures` integer NOT NULL,
	`last_at` integer NOT NULL
);
