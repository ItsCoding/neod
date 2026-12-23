-- The original of a machine that was moved to another box (second box, phase 2, milestone 3). The machine is undefined on its first box
-- (libvirt keeps its disks, UEFI variables and TPM state) and defined on the other; this row holds what is needed to put it back or to
-- delete it, and reserves its name, UUID and volume names while it exists: nothing that deletes or reuses volumes of that box may touch
-- them (`machines/originals.ts`). The row exists from the start of a move (`state` says how far it is) so that a panel that was killed
-- in the middle decides by the facts of both boxes (`machines/move-recovery.ts`).
-- `state`: copying (nothing of the source is changed yet), moving (about to be or just retired), undoing, kept (the move is done),
-- going-back, deleting. `volumes`: JSON list of {pool, volume, bytes} of the source, which are the names on the target too.
-- `target_created`: the volumes the move made on the target before the machine is defined there (the only ones it may remove again).
-- `firmware_before`: JSON object {file: SHA-256} of the UEFI and TPM files the target held for this machine before the move staged its
-- own (files a deleted original left there; `{}`: none). A commit replaces exactly these, an undo puts exactly these back.
CREATE TABLE IF NOT EXISTS `machine_original` (
	`uuid` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`from_box` text NOT NULL,
	`to_box` text NOT NULL,
	`xml` text DEFAULT '' NOT NULL,
	`volumes` text DEFAULT '[]' NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`moved_at` integer NOT NULL,
	`state` text DEFAULT 'copying' NOT NULL,
	`job_id` text,
	`start_after` integer DEFAULT 0 NOT NULL,
	`autostart` integer DEFAULT 0 NOT NULL,
	`target_created` text DEFAULT '[]' NOT NULL,
	`firmware_before` text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `machine_original_name` ON `machine_original` (`name`);
