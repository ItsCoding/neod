-- A backup of a VM whose disks were streamed into the repository is several restic snapshots: the head (`snapshot_id`) and one per
-- disk. `disk_snapshots` is the JSON array of the ids of the disk snapshots; NULL for every other row. Delete and retention forget
-- them together with the head. SQLite has no `ADD COLUMN IF NOT EXISTS`: the journal runs this file once, in one transaction with
-- its record.
ALTER TABLE `vm_backup` ADD `disk_snapshots` text;
