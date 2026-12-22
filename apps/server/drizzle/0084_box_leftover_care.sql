-- What a failed job left on another box is removed only while it is provably the job's own (identity checks) and only while nothing
-- suggests somebody has used it; anything else is kept and shown to the owner. `stamp`: what the job's machine looked like when the job
-- made it; `ended_at`: when the job ended (a volume written later is not the job's); `held`: why the server keeps the thing (shown in
-- the attention list until the row expires).
ALTER TABLE `box_leftover` ADD COLUMN `stamp` text;
--> statement-breakpoint
ALTER TABLE `box_leftover` ADD COLUMN `ended_at` integer;
--> statement-breakpoint
ALTER TABLE `box_leftover` ADD COLUMN `held` text;
