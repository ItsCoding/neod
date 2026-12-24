-- Sign in to apps with neod (feature `app-login`). Storage kind of all three tables: neod (the database under /var/lib/neo,
-- part of neod's encrypted self backup).
--
-- `app_person` (neod, in the encrypted backup): who can sign in to apps: the one owner and any number of guests. A guest never
-- has a row in `owner` or `session`. `id` is random and never reused (the `sub` an app sees). `short_name` and `email` are
-- unique without regard to case. A removed person keeps the row, so the e-mail stays known and can be refused.
-- `updated_at = 0` on the owner: the short name has not been set yet (the server takes NEO_LOGIN_USER at its start).
CREATE TABLE IF NOT EXISTS `app_person` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL CHECK (`kind` IN ('owner', 'guest')),
	`short_name` text NOT NULL,
	`email` text,
	`display_name` text DEFAULT '' NOT NULL,
	`state` text NOT NULL CHECK (`state` IN ('invited', 'active', 'off', 'removed')),
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CHECK (`kind` <> 'owner' OR `state` = 'active')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_person_owner_idx` ON `app_person` (`kind`) WHERE `kind` = 'owner';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_person_short_name_idx` ON `app_person` (`short_name` COLLATE NOCASE);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_person_email_idx` ON `app_person` (`email` COLLATE NOCASE);
--> statement-breakpoint
INSERT INTO `app_person` (`id`, `kind`, `short_name`, `state`, `created_at`, `updated_at`)
SELECT lower(hex(randomblob(16))), 'owner', 'owner', 'active', unixepoch() * 1000, 0
WHERE NOT EXISTS (SELECT 1 FROM `app_person` WHERE `kind` = 'owner');
--> statement-breakpoint
-- exactly one owner: `INSERT OR REPLACE` would remove the row in its way without asking the delete trigger
CREATE TRIGGER IF NOT EXISTS `app_person_owner_insert` BEFORE INSERT ON `app_person`
WHEN EXISTS (
	SELECT 1 FROM `app_person` WHERE `kind` = 'owner' AND (
		NEW.`kind` = 'owner' OR `id` = NEW.`id` OR `short_name` = NEW.`short_name` COLLATE NOCASE
		OR `email` = NEW.`email` COLLATE NOCASE
	)
)
BEGIN
	SELECT RAISE(ABORT, 'there is one owner, who is never replaced, and whose names are taken');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `app_person_owner_delete` BEFORE DELETE ON `app_person` WHEN OLD.`kind` = 'owner'
BEGIN
	SELECT RAISE(ABORT, 'the owner cannot be deleted');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `app_person_kind_update` BEFORE UPDATE OF `kind` ON `app_person` WHEN NEW.`kind` <> OLD.`kind`
BEGIN
	SELECT RAISE(ABORT, 'the kind of a person cannot change');
END;
--> statement-breakpoint
-- `app_client` (neod, in the encrypted backup): an address that asks neod who is there, kept by the owner of its route (kind,
-- ref, slot), because routes are deleted and made again. `policy` is the JSON of `LoginPolicy`. Off until something sets it.
CREATE TABLE IF NOT EXISTS `app_client` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_ref` text NOT NULL,
	`owner_slot` text DEFAULT '' NOT NULL,
	`name` text NOT NULL,
	`policy` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_client_owner_idx` ON `app_client` (`owner_kind`, `owner_ref`, `owner_slot`);
--> statement-breakpoint
-- `app_grant` (neod, in the encrypted backup): the cookie a browser holds for one host; only the SHA-256 of its value is kept.
-- `session_id` is the owner's sign-in to neod (null for a guest, who has no row in `session`). `network` is where it was made.
CREATE TABLE IF NOT EXISTS `app_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`kind` text NOT NULL CHECK (`kind` IN ('desktop', 'login')),
	`person_id` text NOT NULL REFERENCES `app_person` (`id`) ON DELETE CASCADE,
	`session_id` text REFERENCES `session` (`id`) ON DELETE CASCADE,
	`route_id` text NOT NULL,
	`client_id` text REFERENCES `app_client` (`id`) ON DELETE CASCADE,
	`host` text NOT NULL,
	`subject` text NOT NULL,
	`network` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `app_grant_token_hash_idx` ON `app_grant` (`token_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_grant_session_idx` ON `app_grant` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_grant_person_idx` ON `app_grant` (`person_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_grant_expires_idx` ON `app_grant` (`expires_at`);
