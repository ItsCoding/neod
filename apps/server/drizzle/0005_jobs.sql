-- ===== 2a.5: background jobs =====
-- target: what the job works on (a machine or image name). steps, result and params are JSON text.
-- runner: how the job runs ("in-process" or "runner"), so a restart knows whether a process could still be alive.
ALTER TABLE `job` ADD `target` text;
--> statement-breakpoint
ALTER TABLE `job` ADD `steps` text;
--> statement-breakpoint
ALTER TABLE `job` ADD `result` text;
--> statement-breakpoint
ALTER TABLE `job` ADD `params` text;
--> statement-breakpoint
ALTER TABLE `job` ADD `runner` text;
