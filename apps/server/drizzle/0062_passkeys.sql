-- ===== Passkeys (WebAuthn): docs/superpowers/specs/2026-12-13-passkeys-design.md =====
-- `passkey`: one row per passkey of the owner (neo has one owner). `credential_id` is the authenticator's id (base64url, unique);
-- `public_key` is the COSE public key (never a private key); `counter` is the signature counter last seen; `transports` is a JSON
-- array or null; `device_type` is `singleDevice` or `multiDevice`; `backed_up` is updated at every use; `rp_id` is the base domain
-- it was made for (a row of another RP ID is listed but never offered or accepted); `last_used_network` is `lan|tailscale|internet`;
-- `counter_alert_at` is set when a counter went backwards (the passkey may have been copied) and is cleared only by removing it.
-- `login_approval.method` records how the waiting device proved who it is (`password` or `passkey`); a row that exists already
-- reads `password`. `passkey_id` (which passkey) and `with_code` (a code followed it) are carried to the `login.success` audit row
-- when the device is approved. `owner.passwordless` (password and code off for the account) and `owner.code_with_passkey` (a passkey also
-- asks for the 2FA code) are the account settings; both default to off, so nothing changes for an install without passkeys.
CREATE TABLE IF NOT EXISTS `passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`credential_id` text NOT NULL,
	`public_key` blob NOT NULL,
	`counter` integer DEFAULT 0 NOT NULL,
	`transports` text,
	`device_type` text NOT NULL,
	`backed_up` integer NOT NULL,
	`rp_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`last_used_network` text,
	`counter_alert_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `passkey_credential_id_unique` ON `passkey` (`credential_id`);
--> statement-breakpoint
ALTER TABLE `login_approval` ADD `method` text DEFAULT 'password' NOT NULL;
--> statement-breakpoint
ALTER TABLE `login_approval` ADD `passkey_id` text;
--> statement-breakpoint
ALTER TABLE `login_approval` ADD `with_code` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- `passkeys.list` asks the audit table for the last `passkey.code-off`; without this index that is a scan of the whole table.
CREATE INDEX IF NOT EXISTS `audit_action_ts_idx` ON `audit` (`action`,`ts`);
--> statement-breakpoint
ALTER TABLE `owner` ADD `passwordless` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `owner` ADD `code_with_passkey` integer DEFAULT 0 NOT NULL;
