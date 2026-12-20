-- ===== Vulnerabilities: what Trivy found in the host, the Debian VMs and the images (Maintenance M2) =====
-- vuln_scan_run: one row per scan job. `targets` is JSON, one entry per target with its outcome and the findings that scan
-- no longer reported ("fixed since the last scan" is read from it for one day). `result`: running / ok / partial / failed.
-- `db_date` is the build date of the vulnerability database the scan used. `scope` is `all` (every target) or `targets` (a
-- few). Times are epoch milliseconds.
CREATE TABLE IF NOT EXISTS `vuln_scan_run` (
	`id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`db_date` integer,
	`targets` text NOT NULL DEFAULT '[]',
	`result` text NOT NULL,
	`job_id` text,
	`scope` text NOT NULL DEFAULT 'all'
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `vuln_scan_run_started_idx` ON `vuln_scan_run` (`started_at`);
--> statement-breakpoint
-- vuln_finding: one row per (target, package, vulnerability). A scan that no longer reports a row deletes it. `status` is
-- Trivy's status (affected / fixed / will_not_fix / fix_deferred / end_of_life); `fixed` is the fixed version or null.
-- target_kind is host / vm / image; target_ref is `host`, the machine uuid or the image reference.
CREATE TABLE IF NOT EXISTS `vuln_finding` (
	`target_kind` text NOT NULL,
	`target_ref` text NOT NULL,
	`pkg` text NOT NULL,
	`installed` text NOT NULL,
	`fixed` text,
	`cve` text NOT NULL,
	`severity` text NOT NULL,
	`status` text NOT NULL,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	PRIMARY KEY (`target_kind`, `target_ref`, `pkg`, `cve`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `vuln_finding_cve_idx` ON `vuln_finding` (`cve`);
--> statement-breakpoint
-- vuln_detail: what Trivy says about one vulnerability id (the same in every target). description is capped at 4 KB,
-- `refs` holds at most 12 https links (JSON).
CREATE TABLE IF NOT EXISTS `vuln_detail` (
	`cve` text PRIMARY KEY NOT NULL,
	`title` text,
	`description` text,
	`cvss_score` real,
	`cvss_vector` text,
	`published_at` integer,
	`primary_url` text,
	`refs` text NOT NULL DEFAULT '[]',
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
-- vuln_ignore: an id the owner chose to hide for one target.
CREATE TABLE IF NOT EXISTS `vuln_ignore` (
	`target_kind` text NOT NULL,
	`target_ref` text NOT NULL,
	`cve` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY (`target_kind`, `target_ref`, `cve`)
);
--> statement-breakpoint
-- vuln_image_check: the result of "Check new image", cached per remote digest. `local_digest` is the local image the
-- comparison was made against (a later check with another local image replaces the row). fixes / still_affected are JSON
-- lists of ids.
CREATE TABLE IF NOT EXISTS `vuln_image_check` (
	`remote_digest` text PRIMARY KEY NOT NULL,
	`local_digest` text,
	`checked_at` integer NOT NULL,
	`fixes` text NOT NULL DEFAULT '[]',
	`still_affected` text NOT NULL DEFAULT '[]'
);
