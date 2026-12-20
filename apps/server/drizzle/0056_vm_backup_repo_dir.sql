-- ===== A VM backup in the restic repository remembers which repository folder it is in (review 5, m8) =====
-- vm_backup.repo_dir: `/mnt/neo/<share>/<folder>` of the repository a `restic` row was made in. Null: a folder backup, or a snapshot from
-- before this column (it is then looked up in the repository as it is now).
ALTER TABLE `vm_backup` ADD `repo_dir` text;
