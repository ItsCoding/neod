-- When the owner's session was proven with a passkey: a sign-in with one, or a confirm with one later (NULL: never). An
-- app of `app-login` may ask for it. SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one
-- transaction with its record.
ALTER TABLE `session` ADD COLUMN `passkey_at` integer;
