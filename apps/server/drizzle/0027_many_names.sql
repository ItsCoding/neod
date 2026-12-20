-- ===== Many internal and public names per stack and VM =====
-- Parts, in order, each under its own "Part N" comment header. Later milestones append parts at the end of this file.
-- (Never write the statement-breakpoint marker inside a comment: the migrator splits on it, even there.)

-- ===== Part 1 (gateway): a route owner can have several routes =====
-- gateway_route.owner_slot names one of the owner's routes. Existing rows keep '' (the owner's only route); later parts give
-- stack and VM routes their real slots. The owner index takes the slot in, so one owner can hold several routes; the label
-- stays unique across all owners and slots (gateway_route_label_unique is not touched).
ALTER TABLE `gateway_route` ADD `owner_slot` text DEFAULT '' NOT NULL;
--> statement-breakpoint
DROP INDEX `gateway_route_owner_unique`;
--> statement-breakpoint
CREATE UNIQUE INDEX `gateway_route_owner_unique` ON `gateway_route` (`owner_kind`,`owner_ref`,`owner_slot`);
--> statement-breakpoint
-- ===== Part 2 (stack exposure): a stack can have several internal names =====
-- stack_exposure becomes a list: id (12 hex, also the slot of the name's gateway route) is the primary key, stack_id is only
-- an index. SQLite cannot change a primary key in place, so the table is rebuilt: copy (in the old row order), add a row for
-- every stack that has `stack.internal` but no row yet (created by the wizard, nothing chosen so far), make labels unique,
-- swap, index. A copied name whose label a route of another owner serves (a machine, desktop app or VS Code route took it
-- while the name was switched off or undeployed) is renamed: the live route keeps its URL, and the name never served it.
-- A wizard-only stack may already serve a route (its deploy put one): the new row then takes label, auth and access
-- from that route, so the live URL and its protection stay as they are. Without a route the label is the stack name as a DNS
-- label (made unique when a route of another owner already holds it), `none` auth and any access. The label is unique across
-- all rows: of several rows with one label the row whose stack serves a route with that label keeps it, then an enabled row,
-- then the oldest; the others are renamed, not dropped, so the upgrade cannot fail on it. The stack column `internal` stays,
-- no longer read or written.
CREATE TABLE `stack_exposure_new` (
	`id` text PRIMARY KEY NOT NULL,
	`stack_id` text NOT NULL,
	`label` text NOT NULL,
	`service` text NOT NULL,
	`port` integer NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`access` text NOT NULL,
	`auth` text DEFAULT 'none' NOT NULL,
	`check` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `stack_exposure_new` (`id`, `stack_id`, `label`, `service`, `port`, `enabled`, `access`, `auth`, `check`, `updated_at`)
SELECT lower(hex(randomblob(6))), e.`stack_id`,
	CASE WHEN EXISTS (
		SELECT 1 FROM `gateway_route` r
		WHERE r.`label` = e.`label` AND NOT (r.`owner_kind` = 'stack' AND r.`owner_ref` = e.`stack_id`)
	) THEN substr(e.`label`, 1, 56) || '-' || lower(hex(randomblob(3))) ELSE e.`label` END,
	e.`service`, e.`port`, e.`enabled`, e.`access`, e.`auth`, e.`check`, e.`updated_at`
FROM `stack_exposure` e ORDER BY e.rowid;
--> statement-breakpoint
INSERT INTO `stack_exposure_new` (`id`, `stack_id`, `label`, `service`, `port`, `enabled`, `access`, `auth`, `check`, `updated_at`)
SELECT lower(hex(randomblob(6))), s.`id`,
	CASE WHEN own.`id` IS NOT NULL THEN own.`label`
	WHEN EXISTS (
		SELECT 1 FROM `gateway_route` r
		WHERE r.`label` = substr(trim(replace(s.`name`, '_', '-'), '-'), 1, 63)
			AND NOT (r.`owner_kind` = 'stack' AND r.`owner_ref` = s.`id`)
	) THEN substr(trim(replace(s.`name`, '_', '-'), '-'), 1, 56) || '-' || lower(hex(randomblob(3)))
	ELSE substr(trim(replace(s.`name`, '_', '-'), '-'), 1, 63) END,
	json_extract(s.`internal`, '$.service'), json_extract(s.`internal`, '$.port'), 1,
	CASE WHEN own.`id` IS NOT NULL AND json_extract(own.`access`, '$.kind') IS NOT NULL THEN own.`access` ELSE '{"kind":"any"}' END,
	coalesce(own.`auth`, 'none'), NULL, s.`updated_at`
FROM `stack` s
LEFT JOIN `gateway_route` own ON own.`owner_kind` = 'stack' AND own.`owner_ref` = s.`id`
WHERE s.`internal` IS NOT NULL
	AND json_extract(s.`internal`, '$.service') IS NOT NULL
	AND json_extract(s.`internal`, '$.port') IS NOT NULL
	AND NOT EXISTS (SELECT 1 FROM `stack_exposure` e WHERE e.`stack_id` = s.`id`)
ORDER BY s.`created_at`;
--> statement-breakpoint
UPDATE `stack_exposure_new` SET `label` = substr(`label`, 1, 56) || '-' || lower(hex(randomblob(3)))
WHERE rowid NOT IN (
	SELECT rowid FROM (
		SELECT x.rowid, row_number() OVER (
			PARTITION BY x.`label`
			ORDER BY EXISTS (
				SELECT 1 FROM `gateway_route` g WHERE g.`owner_kind` = 'stack' AND g.`owner_ref` = x.`stack_id` AND g.`label` = x.`label`
			) DESC, x.`enabled` DESC, x.rowid
		) AS n FROM `stack_exposure_new` x
	) WHERE n = 1
);
--> statement-breakpoint
DROP TABLE `stack_exposure`;
--> statement-breakpoint
ALTER TABLE `stack_exposure_new` RENAME TO `stack_exposure`;
--> statement-breakpoint
CREATE INDEX `stack_exposure_stack_idx` ON `stack_exposure` (`stack_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_exposure_label_unique` ON `stack_exposure` (`label`);
--> statement-breakpoint
UPDATE `gateway_route` SET `owner_slot` = (SELECT `id` FROM `stack_exposure` WHERE `stack_id` = `gateway_route`.`owner_ref`)
WHERE `owner_kind` = 'stack' AND EXISTS (SELECT 1 FROM `stack_exposure` WHERE `stack_id` = `gateway_route`.`owner_ref`);

--> statement-breakpoint
-- ===== Part 3 (machine web addresses): a machine can have several web addresses =====
-- Every existing machine route gets its own opaque 12-hex slot (a machine had exactly one route until now), so that more
-- routes of the same machine can be added under other slots. The route keeps its id, label and upstream.
UPDATE `gateway_route` SET `owner_slot` = lower(hex(randomblob(6))) WHERE `owner_kind` = 'machine';
--> statement-breakpoint
-- ===== Part 4 (public names of machines): a VM's public name has its own target =====
-- Until now a machine's public name had no target: it followed the machine's only web address. It now stores its own pinned
-- target (address, port, scheme, certificate check). Existing names copy the target of the web address they followed, so
-- they keep serving exactly what they served. A name whose machine has no route (already broken, and not served today
-- either) keeps null columns and is not served.
ALTER TABLE `public_hostname` ADD `machine_host` text;
--> statement-breakpoint
ALTER TABLE `public_hostname` ADD `machine_scheme` text;
--> statement-breakpoint
ALTER TABLE `public_hostname` ADD `machine_tls_insecure` integer;
--> statement-breakpoint
UPDATE `public_hostname` SET
	`machine_host` = (SELECT json_extract(r.`upstream`, '$.host') FROM `gateway_route` r WHERE r.`owner_kind` = 'machine' AND r.`owner_ref` = `public_hostname`.`machine_id` ORDER BY r.`rowid` LIMIT 1),
	`port` = (SELECT json_extract(r.`upstream`, '$.port') FROM `gateway_route` r WHERE r.`owner_kind` = 'machine' AND r.`owner_ref` = `public_hostname`.`machine_id` ORDER BY r.`rowid` LIMIT 1),
	`machine_scheme` = (SELECT json_extract(r.`upstream`, '$.scheme') FROM `gateway_route` r WHERE r.`owner_kind` = 'machine' AND r.`owner_ref` = `public_hostname`.`machine_id` ORDER BY r.`rowid` LIMIT 1),
	`machine_tls_insecure` = (SELECT coalesce(json_extract(r.`upstream`, '$.tlsInsecure'), 0) FROM `gateway_route` r WHERE r.`owner_kind` = 'machine' AND r.`owner_ref` = `public_hostname`.`machine_id` ORDER BY r.`rowid` LIMIT 1)
WHERE `kind` = 'machine' AND EXISTS (
	SELECT 1 FROM `gateway_route` r
	WHERE r.`owner_kind` = 'machine' AND r.`owner_ref` = `public_hostname`.`machine_id` AND json_extract(r.`upstream`, '$.host') IS NOT NULL
);
