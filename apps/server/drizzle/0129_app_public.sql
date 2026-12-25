-- neod (the database, part of neod's encrypted self backup): what neod keeps about a public name behind Cloudflare Access.
-- `tell_app`: the app is told who signed in. `confirmed_target`: the machine and port the owner confirmed nothing else
-- reaches. `pass_audience`: the id this name's passes are made for. `access_aud` is the audience of the Access application
-- `access_app_id` and counts only while the name still has that application. The row goes with the name.
CREATE TABLE IF NOT EXISTS `app_public` (
	`hostname_id` text PRIMARY KEY NOT NULL REFERENCES `public_hostname`(`id`) ON DELETE CASCADE,
	`tell_app` integer DEFAULT false NOT NULL,
	`confirmed_target` text,
	`pass_audience` text,
	`access_app_id` text,
	`access_aud` text
);
