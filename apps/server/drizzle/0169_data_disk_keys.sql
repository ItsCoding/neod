-- The owner's word that the recovery key of an encrypted data disk is written down: when and who. The key itself is never here.
-- No row: not confirmed. The row goes when the disk is erased again or taken off the list.
CREATE TABLE IF NOT EXISTS `data_disk_key` (
	`slot` text PRIMARY KEY NOT NULL,
	`confirmed_at` integer NOT NULL,
	`confirmed_by` text NOT NULL
);
