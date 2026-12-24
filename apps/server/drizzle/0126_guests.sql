-- neod (the database, part of neod's encrypted self backup). Guests of `app-login`: they sign in to apps and never to
-- neod, so nothing here is a row of `owner`, `session` or `passkey`. Times are epoch milliseconds.
-- `app_invite`: a link that sets up a passkey, once. Only the SHA-256 of its secret is kept; `used_at` once it was used.
CREATE TABLE IF NOT EXISTS `app_invite` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL REFERENCES `app_person` (`id`) ON DELETE CASCADE,
	`secret_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_invite_secret_idx` ON `app_invite` (`secret_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_invite_person_idx` ON `app_invite` (`person_id`);
--> statement-breakpoint
-- `app_passkey`: the passkeys of guests, never looked up together with the owner's (`passkey`).
CREATE TABLE IF NOT EXISTS `app_passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL REFERENCES `app_person` (`id`) ON DELETE CASCADE,
	`credential_id` text NOT NULL,
	`public_key` blob NOT NULL,
	`counter` integer NOT NULL,
	`transports` text,
	`rp_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`last_used_network` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_passkey_credential_idx` ON `app_passkey` (`credential_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_passkey_person_idx` ON `app_passkey` (`person_id`);
--> statement-breakpoint
-- `app_session`: a guest's sign-in on the sign-in host, made by one passkey and ended with it.
CREATE TABLE IF NOT EXISTS `app_session` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`person_id` text NOT NULL REFERENCES `app_person` (`id`) ON DELETE CASCADE,
	`passkey_id` text NOT NULL REFERENCES `app_passkey` (`id`) ON DELETE CASCADE,
	`network` text NOT NULL,
	`user_agent` text NOT NULL DEFAULT '',
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_session_token_idx` ON `app_session` (`token_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_session_person_idx` ON `app_session` (`person_id`);
--> statement-breakpoint
-- `app_access`: which guest may open which address, by the owner of the route (routes are deleted and made again).
CREATE TABLE IF NOT EXISTS `app_access` (
	`person_id` text NOT NULL REFERENCES `app_person` (`id`) ON DELETE CASCADE,
	`owner_kind` text NOT NULL,
	`owner_ref` text NOT NULL,
	`owner_slot` text NOT NULL DEFAULT '',
	`created_at` integer NOT NULL,
	PRIMARY KEY (`person_id`, `owner_kind`, `owner_ref`, `owner_slot`)
);
