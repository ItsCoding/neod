-- ===== Stack files: the snapshot of a stack's files at each deploy =====
-- stack_revision.files_commit: the id of the commit in the stack's internal git repository (NEO_STACKS_STATE/<id>/files.git)
-- that holds the stack's files as they were when this revision deployed; null when they were not versioned (git and directory
-- stacks, a revision from before this feature, a snapshot that failed). files_changed: JSON `{entries: [{path, change, bytes}],
-- total}`, the files this revision changed against the revision before it (change is A, M or D; at most 500 entries, `total`
-- counts all). files_note: why the files were not versioned (too large, unreadable), shown in the deployment list.
-- (ALTER TABLE ADD COLUMN is not repeatable in SQLite: the migrator runs this file once, the journal keeps track.)
ALTER TABLE `stack_revision` ADD COLUMN `files_commit` text;
--> statement-breakpoint
ALTER TABLE `stack_revision` ADD COLUMN `files_changed` text;
--> statement-breakpoint
ALTER TABLE `stack_revision` ADD COLUMN `files_note` text;
