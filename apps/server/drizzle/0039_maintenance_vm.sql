-- ===== Maintenance: what neo last found out about the updates in each Debian VM (M1) =====
-- maint_vm_check: one row per VM, keyed by the machine id. `collected_at` is the time of the last attempt; `data_at` is the time
-- of the last successful one (what the data is as old as; null before the first). `status` is ok / failed / not-covered,
-- `reason` says why when it is not ok. A failed collection keeps the earlier `os_release`,
-- `updates` and `dpkg_status`. `os_release`, `updates` are JSON; `dpkg_status` is the VM's /var/lib/dpkg/status, gzipped (kept
-- for the vulnerability scan). `lists_age_ms` is how old the VM's package lists were. Times are epoch milliseconds.
CREATE TABLE IF NOT EXISTS `maint_vm_check` (
	`machine_id` text PRIMARY KEY NOT NULL,
	`collected_at` integer NOT NULL,
	`data_at` integer,
	`status` text NOT NULL,
	`reason` text,
	`os_release` text,
	`lists_age_ms` integer,
	`updates` text NOT NULL DEFAULT '[]',
	`reboot_required` integer NOT NULL DEFAULT 0,
	`dpkg_status` blob
);
