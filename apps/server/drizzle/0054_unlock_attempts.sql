-- ===== Encrypted state: the unlock log =====
-- unlock_attempts: one row per attempt to open the encrypted state volume (the lock page, `sudo neo-unlock`), copied from
-- /run/neo-unlock/attempts when neo starts. `at` is epoch milliseconds, `source` the address that asked (`192.168.1.20`,
-- `ssh:10.0.0.5`, `console`), `result` is opened / wrong / busy / already-open / error. Never a password. A line imported twice
-- is the same row (unique on at, source, result); rows older than 365 days are deleted by neo.
CREATE TABLE IF NOT EXISTS `unlock_attempts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`source` text NOT NULL,
	`result` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `unlock_attempts_unique` ON `unlock_attempts` (`at`, `source`, `result`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `unlock_attempts_at_idx` ON `unlock_attempts` (`at`);
