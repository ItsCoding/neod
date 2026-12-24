-- The owner's word that a machine or a device may be told who signed in although neod cannot see its ports (0: not given).
-- SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one transaction with its record.
ALTER TABLE `app_client` ADD COLUMN `ports_confirmed` integer NOT NULL DEFAULT false;
