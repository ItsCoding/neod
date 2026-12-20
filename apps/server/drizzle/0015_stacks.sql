-- ===== 3.3 / 3.7: stacks, revisions, env vars, sealed secrets, neo-proxy addresses =====
-- stack: neo's metadata of a compose project. Docker stays the source of truth for containers (D10).
-- `internal` and `direct` are the publishing choices (3.8 reads and writes them): `{service, port}` and
-- `{service, containerPort, hostPort}`.
CREATE TABLE `stack` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_kind` text NOT NULL,
	`source` text NOT NULL,
	`tags` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`auto_deploy` text NOT NULL,
	`restart_policy` text NOT NULL,
	`hooks` text NOT NULL,
	`limits` text NOT NULL,
	`lan_access` integer DEFAULT 0 NOT NULL,
	`compose_draft` text,
	`draft_sha256` text,
	`deployed_rev` integer,
	`approval` text,
	`internal` text,
	`direct` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_name_unique` ON `stack` (`name`);
--> statement-breakpoint
-- stack_revision: one row per deploy. `env_plain` holds the plain variables only, `secret_keys` the NAMES of the secrets
-- (never a value). `risks` are the D8 flags of the deployed model (the next auto-deploy is judged against them);
-- `lan_access` is what the override was generated with (a change recreates the networks).
CREATE TABLE `stack_revision` (
	`stack_id` text NOT NULL,
	`rev` integer NOT NULL,
	`at` integer NOT NULL,
	`trigger` text NOT NULL,
	`message` text DEFAULT '' NOT NULL,
	`commit` text,
	`compose_text` text NOT NULL,
	`compose_sha256` text NOT NULL,
	`env_plain` text NOT NULL,
	`secret_keys` text NOT NULL,
	`override_text` text,
	`images` text NOT NULL,
	`risks` text NOT NULL,
	`lan_access` integer DEFAULT 0 NOT NULL,
	`result` text NOT NULL,
	`duration_ms` integer,
	`note` text,
	`job_id` text,
	PRIMARY KEY(`stack_id`, `rev`)
);
--> statement-breakpoint
-- stack_env: the variables neo passes to compose. A secret's value is not here: it is sealed as `stack/<id>/env/<KEY>`.
CREATE TABLE `stack_env` (
	`stack_id` text NOT NULL,
	`key` text NOT NULL,
	`kind` text NOT NULL,
	`value_plain` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`stack_id`, `key`)
);
--> statement-breakpoint
-- sealed_secret: AES-256-GCM blobs, the name is the AAD.
CREATE TABLE `sealed_secret` (
	`name` text PRIMARY KEY NOT NULL,
	`blob` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
-- stack_ip: the fixed address of a published service on neo-proxy (3.7).
CREATE TABLE `stack_ip` (
	`stack_id` text NOT NULL,
	`service` text NOT NULL,
	`ip` text NOT NULL,
	PRIMARY KEY(`stack_id`, `service`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_ip_ip_unique` ON `stack_ip` (`ip`);
--> statement-breakpoint
-- stack_subnet: the /24 of a network of a stack that may reach the LAN (3.7).
CREATE TABLE `stack_subnet` (
	`stack_id` text NOT NULL,
	`network` text NOT NULL,
	`subnet` text NOT NULL,
	PRIMARY KEY(`stack_id`, `network`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_subnet_subnet_unique` ON `stack_subnet` (`subnet`);
