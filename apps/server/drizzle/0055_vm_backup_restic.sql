-- ===== VM backups in the restic repository (encrypted state, E2) =====
-- vm_backup.format: `folder` (a plaintext backup folder on the share, every backup before this migration) or `restic` (one snapshot of
-- the repository of the Docker backups). vm_backup.snapshot_id: the restic snapshot's id for a `restic` row, null for a folder.
ALTER TABLE `vm_backup` ADD `format` text DEFAULT 'folder' NOT NULL;
--> statement-breakpoint
ALTER TABLE `vm_backup` ADD `snapshot_id` text;
