-- ===== Notifications: docs/superpowers/specs/2026-12-15-backups-overview-disk-design.md (section 6a, section 8 items 4 and 20) =====
-- `push_subscription`: one browser of the owner that turned on push for neo (the push service's endpoint, the browser's public key and
-- auth secret, a name for the device). `notification_log`: every attempt to tell the owner something (the page shows the last 200).
-- `notification_state`: a condition that is on right now (a backup that is failed, ...): when it began and when it was last sent, so
-- there is one message per change and a reminder after 24 hours. The SMTP settings and the event switches are `setting` rows
-- (`notify.smtp`, `notify.events`); the SMTP password and the push key pair are in `sealed_secret`.
CREATE TABLE IF NOT EXISTS `push_subscription` (
	`id` text PRIMARY KEY NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_ok_at` integer,
	`last_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `push_subscription_endpoint_idx` ON `push_subscription` (`endpoint`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `notification_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_key` text NOT NULL,
	`channel` text NOT NULL,
	`at` integer NOT NULL,
	`result` text NOT NULL,
	`error` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notification_log_at_idx` ON `notification_log` (`at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `notification_state` (
	`key` text PRIMARY KEY NOT NULL,
	`since` integer NOT NULL,
	`last_sent_at` integer
);
