-- Stacks on a second box (second box, phase 3). `box` says where a thing is: a stack's is set when it is made and never changes; NULL in
-- `job` and `audit` means this server. `job.remote` is set while a job of this server is carried out by a unit on another box: "pending"
-- from just before its input leaves this server (only the box's own word settles it from then on), "cancel" once the owner asked to
-- cancel it. SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one transaction with its record.
ALTER TABLE `stack` ADD COLUMN `box` text DEFAULT 'local' NOT NULL;
--> statement-breakpoint
ALTER TABLE `job` ADD COLUMN `box` text;
--> statement-breakpoint
ALTER TABLE `job` ADD COLUMN `remote` text;
--> statement-breakpoint
ALTER TABLE `audit` ADD COLUMN `box` text;
