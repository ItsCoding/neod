-- neod (the database, part of neod's encrypted self backup): the sign-in for apps from outside.
-- `oidc_client`: an app the owner registered; its secret is sealed in `sealed_secret` as `app-login/client/<id>`.
CREATE TABLE IF NOT EXISTS `oidc_client` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`redirect_uris` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
-- Which guest may sign in to which app. The owner may to every one and has no row here.
CREATE TABLE IF NOT EXISTS `oidc_client_access` (
	`client_id` text NOT NULL REFERENCES `oidc_client` (`id`) ON DELETE CASCADE,
	`person_id` text NOT NULL REFERENCES `app_person` (`id`) ON DELETE CASCADE,
	`created_at` integer NOT NULL,
	PRIMARY KEY (`client_id`, `person_id`)
);
--> statement-breakpoint
-- What the sign-in in progress is made of: sessions, grants, codes and tokens. `id_hash`: the SHA-256 of an id that is
-- itself the value of a code or token. A restore from a backup empties the table.
CREATE TABLE IF NOT EXISTS `oidc_record` (
	`model` text NOT NULL,
	`id_hash` text NOT NULL,
	`payload` text NOT NULL,
	`grant_id` text,
	`uid` text,
	`person_id` text,
	`client_id` text,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	PRIMARY KEY (`model`, `id_hash`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oidc_record_grant_idx` ON `oidc_record` (`grant_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oidc_record_uid_idx` ON `oidc_record` (`model`, `uid`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oidc_record_person_idx` ON `oidc_record` (`person_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oidc_record_expires_idx` ON `oidc_record` (`expires_at`);
--> statement-breakpoint
-- The public half of each key that signs what an app is told, as `app_pass_key` for the pass; the private half is sealed as
-- `app-login/provider-key/<id>`.
CREATE TABLE IF NOT EXISTS `oidc_key` (
	`id` text PRIMARY KEY NOT NULL,
	`public_jwk` text NOT NULL,
	`created_at` integer NOT NULL,
	`signs_from` integer NOT NULL,
	`retired_at` integer
);
