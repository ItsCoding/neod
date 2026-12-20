-- ===== The daily scan of other servers: .superpowers/sdd/scan/brief.md (milestone S1) =====
-- `backup_server.last_scan` is a JSON object about the newest scan (at, error, found: what the server had, with its titles);
-- `backup_server.scan_ignored` is a JSON array of what the owner chose not to back up (kind and name). Both stay null until a scan or
-- an ignore. Nothing in them is a credential; a name that came from a server was checked before it was stored.
ALTER TABLE `backup_server` ADD COLUMN `last_scan` text;
--> statement-breakpoint
ALTER TABLE `backup_server` ADD COLUMN `scan_ignored` text;
