-- What a terminal session is titled by. `named`: 1 the owner named it, 0 neod did; NULL for a session from before this column (and
-- for a name a create sent without saying the owner typed it), where the name itself says which (`sessionTitles` in @neo/shared).
-- `repo`: the folder name of the Git repository around the pane's folder, as the last listing found it. SQLite has no
-- `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one transaction with its record.
ALTER TABLE `terminal_session` ADD COLUMN `named` integer;
--> statement-breakpoint
ALTER TABLE `terminal_session` ADD COLUMN `repo` text;
