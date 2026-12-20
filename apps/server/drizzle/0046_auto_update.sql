-- ===== Auto-update: items and runs =====
-- auto_update_item: one row per thing that can be updated by itself: a stack, an image project, a Debian VM, the host, or a
-- loose container (`kind`, and `ref`: the stack id, the project id, the machine id, `host`, the container name). `name` is the
-- last known display name. `overrides` is JSON (a field that is absent or null follows the defaults in the setting
-- `autoUpdate.defaults`). `hold_reason` is null while the item is not held; `held_at` is when it was held. `sudo_check` is the
-- JSON result of the last VM sudo check. `last_run_id` and `last_run_at` (the start of the run) name the latest run, `next_due`
-- is the start of the next slot. Times are epoch milliseconds.
-- auto_update_run: one run of an item. `outcome` is null while the run goes; then updated / nothing / held / rolled-back /
-- reverted / failed. `steps`, `held` (the parts that wait for the owner) and `safety` (the backup, snapshot or bundle taken
-- before the update) are JSON. `level` (warn or error) and `seen` drive the Home attention item. `reboot_waiting` is 1 when the
-- update needs a reboot that was not allowed.
-- The old tables stack_image_policy and image_policy_run stay: the one-time migration of the old settings reads them.
CREATE TABLE IF NOT EXISTS `auto_update_item` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`name` text NOT NULL,
	`overrides` text NOT NULL DEFAULT '{}',
	`hold_reason` text,
	`held_at` integer,
	`sudo_check` text,
	`last_run_id` text,
	`last_run_at` integer,
	`next_due` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `auto_update_item_kind_ref_unique` ON `auto_update_item` (`kind`, `ref`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `auto_update_run` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL REFERENCES `auto_update_item`(`id`) ON DELETE CASCADE,
	`job_id` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`outcome` text,
	`steps` text NOT NULL DEFAULT '[]',
	`held` text NOT NULL DEFAULT '[]',
	`safety` text,
	`summary` text NOT NULL DEFAULT '',
	`level` text,
	`reboot_waiting` integer NOT NULL DEFAULT 0,
	`seen` integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `auto_update_run_item_idx` ON `auto_update_run` (`item_id`, `started_at`);
