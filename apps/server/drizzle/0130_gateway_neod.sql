-- The internal addresses the owner marked by command as leading to another neod. `host` is the name that neod answers to.
CREATE TABLE IF NOT EXISTS `gateway_neod` (
	`owner_kind` text NOT NULL,
	`owner_ref` text NOT NULL,
	`owner_slot` text NOT NULL DEFAULT '',
	`host` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY (`owner_kind`, `owner_ref`, `owner_slot`)
);
