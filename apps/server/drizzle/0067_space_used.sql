-- ===== Space used per backup item and per run: .superpowers/sdd/backups-ux/brief.md (milestone B1) =====
-- `backup_item_space`: one row per item (any kind): the space the item's kept snapshots use in the backup repository (`restic stats
-- --mode raw-data`, deduplicated inside the item) and when it was measured. No row: not known yet.
-- `kept_bytes` on the three run tables: the item's space used right after that run (this run plus the kept older ones); null for
-- every run from before this release and for a run whose measuring failed. Nothing here is a credential.
CREATE TABLE IF NOT EXISTS `backup_item_space` (
	`item_id` text PRIMARY KEY NOT NULL,
	`bytes` integer NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `backup_run` ADD COLUMN `kept_bytes` integer;
--> statement-breakpoint
ALTER TABLE `docker_backup_run` ADD COLUMN `kept_bytes` integer;
--> statement-breakpoint
ALTER TABLE `vm_backup` ADD COLUMN `kept_bytes` integer;
