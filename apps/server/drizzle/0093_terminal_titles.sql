-- What a terminal session is titled by. `named`: 1 the owner named it, 0 neod did; NULL for a session from before this column (and
-- for a name a create sent without saying who chose it, unless it is the target's label), where the name itself says which
-- (`sessionTitles` in @neo/shared). `repo`: the folder name of the Git repository around the pane's folder, as the last listing
-- found it. `number`: which of its target's sessions this is, to tell alike titles apart. A session from before that runs gets it
-- when it is next listed (NULL until then). One that had ended is never listed: it gets it here, per target, oldest first, behind
-- the numbers the running ones will take. SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one
-- transaction with its record.
ALTER TABLE `terminal_session` ADD COLUMN `named` integer;
--> statement-breakpoint
ALTER TABLE `terminal_session` ADD COLUMN `repo` text;
--> statement-breakpoint
ALTER TABLE `terminal_session` ADD COLUMN `number` integer;
--> statement-breakpoint
UPDATE `terminal_session` SET `number` = (
	SELECT count(*) FROM `terminal_session` AS `other`
	WHERE `other`.`target` = `terminal_session`.`target`
		AND (`other`.`state` <> 'ended' OR (`other`.`created_at`, `other`.`id`) <= (`terminal_session`.`created_at`, `terminal_session`.`id`))
)
WHERE `state` = 'ended' AND `number` IS NULL;
