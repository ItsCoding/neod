-- ===== 2b.6: VM key enrolment for the terminal =====
-- vm_terminal_target: a machine whose VM user got neo's key (enrolment). Keyed by the machine's uuid; the name is kept
-- for display and lookups. host_key_alias is the ssh HostKeyAlias under which the VM's host keys are trusted, so a
-- changed IP address does not make neo trust another machine.
CREATE TABLE `vm_terminal_target` (
	`machine_uuid` text PRIMARY KEY NOT NULL,
	`machine_name` text NOT NULL,
	`user` text NOT NULL,
	`port` integer DEFAULT 22 NOT NULL,
	`enrolled_at` integer NOT NULL,
	`host_key_alias` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vm_terminal_target_machine_name_unique` ON `vm_terminal_target` (`machine_name`);
