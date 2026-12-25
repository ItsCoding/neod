-- ===== Approving a new browser from an approved device =====
-- `login_request`: the browsers that ask to be let in and how each was answered, the list the owner sees (kind: neod). Up to
-- three wait at once. Only hashes of the challenge and of the address decide anything; `ip` is kept for the list. `code` is what
-- `neo device approve` takes, emptied as soon as a request is answered or has run out. `state` is `waiting`, `approved`,
-- `refused`, `expired` or `too-many` and leaves `waiting` once. `taken_at` is set when the browser picked its approval up.
-- `login_device.approved_by`: the device that approved this one. `push_subscription.device_id`: the device that turned it on.
-- `login_approval` and `login_approval_mark` (the one waiting browser of 0059) are no longer read.
-- A home network that lets browsers in by the button or the command also lets the owner's devices approve them, once, with a
-- note for the owner. A saved `cli` or `none` stays as it is, and so do the other networks.
CREATE TABLE IF NOT EXISTS `login_request` (
	`id` text PRIMARY KEY NOT NULL,
	`challenge_hash` text NOT NULL,
	`ip_hash` text NOT NULL,
	`ip` text NOT NULL,
	`device_name` text NOT NULL,
	`network` text NOT NULL,
	`via` text NOT NULL,
	`devices` integer DEFAULT 0 NOT NULL,
	`method` text NOT NULL,
	`passkey_id` text,
	`with_code` integer DEFAULT 0 NOT NULL,
	`code` text NOT NULL,
	`wrong_codes` integer DEFAULT 0 NOT NULL,
	`wrong_at` integer,
	`contested` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`answered_at` integer,
	`answered_via` text,
	`answered_device_id` text,
	`taken_at` integer,
	`pushed_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `login_request_state_idx` ON `login_request` (`state`, `created_at`);
--> statement-breakpoint
ALTER TABLE `login_device` ADD `approved_by` text;
--> statement-breakpoint
ALTER TABLE `push_subscription` ADD `device_id` text;
--> statement-breakpoint
DELETE FROM `login_approval_mark`;
--> statement-breakpoint
DELETE FROM `login_approval`;
--> statement-breakpoint
INSERT OR IGNORE INTO `setting` (`key`, `value`, `updated_at`)
SELECT 'signin.devicesNote', 'true', unixepoch() * 1000 FROM `owner`
WHERE NOT EXISTS (
	SELECT 1 FROM `setting`
	WHERE `key` = 'access.policy'
		AND CASE WHEN json_valid(`value`) THEN json_extract(`value`, '$.signin.lan.newDevices') END = 'cli'
)
LIMIT 1;
--> statement-breakpoint
UPDATE `setting` SET `value` = json_set(`value`, '$.signin.lan.newDevices', 'device-button')
WHERE `key` = 'access.policy'
	AND CASE WHEN json_valid(`value`) THEN json_extract(`value`, '$.signin.lan.newDevices') END = 'button';
