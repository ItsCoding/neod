-- ===== Notes: tombstones of notes deleted for good =====
-- note_deleted: one row per note id removed by "delete forever", written in the same transaction. The Markdown copy of a note is
-- removed from the share only for an id that is recorded here (kept 30 days); a copy of an id the database does not know at all
-- (a restored or reinstalled database, a share kept from before) is moved aside, never deleted.
CREATE TABLE `note_deleted` (
	`id` text PRIMARY KEY NOT NULL,
	`deleted_at` integer NOT NULL
);
