-- ===== Backups of other servers: files rsync could not read are skipped and told, not a failed backup =====
-- `warnings` on a backup run: how many files the run did not copy because they could not be read (or whose copy it could not verify);
-- 0 for every run from before this release and for a run that copied everything. The words are in the run's note (`error`).
ALTER TABLE `backup_run` ADD COLUMN `warnings` integer DEFAULT 0 NOT NULL;
