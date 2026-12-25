-- neod (the database). SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one transaction
-- with its record.
-- `user_handle`: what a guest's passkeys carry, random and not the id apps see.
ALTER TABLE `app_person` ADD COLUMN `user_handle` text;
--> statement-breakpoint
-- `restored_at`: set by a restore of neod on every guest it switched off or found off; cleared at the next switching on,
-- which says that the passkeys are as in the backup.
ALTER TABLE `app_person` ADD COLUMN `restored_at` integer;
--> statement-breakpoint
-- A grant is held by the owner (`session_id`) or by a guest (`guest_session_id`), and ends with that sign-in.
ALTER TABLE `app_grant` ADD COLUMN `guest_session_id` text REFERENCES `app_session` (`id`) ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `app_grant_guest_session_idx` ON `app_grant` (`guest_session_id`);
