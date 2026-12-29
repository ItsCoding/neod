-- ===== Disk app: the scans of a second box =====
-- `box` is the computer a scan is of: `local` (this server) or the id of a box. Every scan there was is this server's. The same
-- root exists on every computer (`/`), so nothing asks for a scan by its root alone.
ALTER TABLE `disk_scan` ADD COLUMN `box` text NOT NULL DEFAULT 'local';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `disk_scan_box_root_idx` ON `disk_scan` (`box`, `root`, `started_at`);
